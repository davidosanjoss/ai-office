// Delegação entre provedores (a regra e os textos estão em shared/delegation.ts): o agente chama
// as ferramentas do MCP do escritório (hooks/office-mcp.mjs), que chegam aqui pela rota
// /api/delegacao. O subagente abre na mesma sala, recebe a tarefa no SessionStart (como o dossiê
// da sessão nova) e o escritório digita "faça a tarefa"; a resposta final dele é lida no Stop e
// fica guardada até quem pediu chamar `aguardar`.

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  type ChildState,
  type ChildView,
  type DelegateKind,
  KIND_LABEL,
  MAX_CHILDREN,
  MAX_DEPTH,
  WAIT_DEFAULT_S,
  WAIT_MAX_S,
  childText,
  delegationBrief,
  delegationPrompt,
  parseKind,
  parseProviderChoice,
} from '../shared/delegation.ts';
import { MASTER_MAX_CHILDREN, checkScope, parseScope } from '../shared/orchestration.ts';
import { PROFESSIONS, PROFESSION_IDS, type DietLevel, type Profession, parseProfession, professionName } from '../shared/professions.ts';
import { type ProviderQuotaInput, chooseProvider, formatQuotasReport } from '../shared/routing.ts';
import type { Agent } from '../shared/types.ts';
import { createAgent, isRunning, nowFile, stopAgent, writeInput } from './agents.ts';
import { CONTEXT_DIR, buildDossier, digestOf, setPendingDossier, tailLines, transcriptOf } from './context.ts';
import { gitInfo } from './git.ts';
import { replyFrom } from './incidents.ts';
import { agyHasMemory, claudeHasMemory, codexMemory } from './memory.ts';
import { planUsage } from './plan.ts';
import { antigravityBin, claudeBin, codexBin } from './platform.ts';
import { recordSessionProfession } from './profession-usage.ts';
import { memoryScope, projectOf } from './projects.ts';
import { store } from './store.ts';
import { codexPlanUsage, usageRecords } from './usage.ts';
import { WorktreeError, mergeWorktree, openPr, worktreeStatus } from './worktree.ts';

export class DelegationError extends Error {}

interface Delegation {
  parentId: string;
  /** Mensagens digitadas (a tarefa e as que vieram com `enviar`) e respostas recebidas. */
  asked: number;
  answered: number;
  reply?: string;
  /** Mensagens esperando o subagente ficar livre. */
  queue: string[];
}

const delegations = new Map<string, Delegation>();
/** Avisa quem está em `aguardar` que a resposta de um subagente chegou. */
const replies = new EventEmitter();
replies.setMaxListeners(0);
const replyFile = (childId: string) => path.join(CONTEXT_DIR, `${childId}-resposta.md`);
const ENTER_DELAY_MS = 200;

const kindOf = (a: Agent): DelegateKind => (a.kind === 'codex' || a.kind === 'antigravity' ? a.kind : 'claude');

function depthOf(agent: Agent): number {
  let depth = 0;
  for (let a: Agent | undefined = agent; a?.delegatedBy && depth <= MAX_DEPTH; a = store.agents.get(a.delegatedBy.id)) depth++;
  return depth;
}

function memoryFor(kind: DelegateKind): boolean {
  if (kind === 'codex') return !!codexMemory();
  if (kind === 'antigravity') return agyHasMemory();
  return claudeHasMemory();
}

/** Pedidos recentes de quem pediu, do arquivo da conversa dele (só o fim; sem modelo). */
function recentPrompts(parent: Agent): string[] {
  const file = transcriptOf(parent);
  if (!file || !fs.existsSync(file)) return [];
  return digestOf(parent, tailLines(file, 512 * 1024)).prompts;
}

export interface DelegateInput {
  provedor?: unknown;
  tarefa?: unknown;
  projeto?: unknown;
  worktree?: unknown;
  nome?: unknown;
  profissao?: unknown;
  excluir_provedor?: unknown;
  escopo?: unknown;
}

/** Snapshot ao vivo dos 3 provedores (disponibilidade + cotas oficiais 5h e semanal). */
export async function providerQuotas(): Promise<ProviderQuotaInput[]> {
  await usageRecords();
  return [
    { kind: 'claude', available: !!claudeBin(), plan: planUsage('claude') },
    { kind: 'codex', available: !!codexBin(), plan: codexPlanUsage() },
    { kind: 'antigravity', available: !!antigravityBin(), plan: planUsage('antigravity') },
  ];
}

/** Relatório enxuto das cotas 5h/semanal e recomendações por profissão (tool MCP `cotas`). */
export async function quotasReport(args: { profissao?: unknown; excluir_provedor?: unknown } = {}): Promise<string> {
  const profRaw = String(args.profissao ?? '').trim();
  const profession = profRaw ? parseProfession(profRaw) : undefined;
  if (profRaw && !profession) {
    throw new DelegationError(`Profissão "${args.profissao}" desconhecida. Use: ${PROFESSION_IDS.join(', ')}.`);
  }
  const exRaw = String(args.excluir_provedor ?? '').trim();
  const excludeProvider = exRaw ? parseKind(exRaw) : undefined;
  if (exRaw && !excludeProvider) throw new DelegationError('excluir_provedor deve ser claude, codex ou antigravity.');
  return formatQuotasReport(await providerQuotas(), Date.now(), profession, excludeProvider);
}

/** Abre o subagente na sala de quem pediu, com a tarefa pronta para o primeiro SessionStart. */
export async function delegate(parentId: string, input: DelegateInput): Promise<string> {
  const parent = store.agents.get(parentId);
  if (!parent || parent.kind === 'shell') throw new DelegationError('Só um agente do escritório pode delegar.');
  if (parent.role === 'worker') throw new DelegationError('Workers do Modo Orquestrado não abrem subagentes; reporte ao Mestre (Odin).');
  const profRaw = String(input.profissao ?? '').trim();
  const professionId = profRaw ? parseProfession(profRaw) : undefined;
  if (profRaw && !professionId) {
    throw new DelegationError(`Profissão "${input.profissao}" desconhecida. Use: ${PROFESSION_IDS.join(', ')}.`);
  }
  const profession: Profession | undefined = professionId ? PROFESSIONS[professionId] : undefined;

  const exRaw = String(input.excluir_provedor ?? '').trim();
  const excludeProvider = exRaw ? parseKind(exRaw) : undefined;
  if (exRaw && !excludeProvider) throw new DelegationError('excluir_provedor deve ser claude, codex ou antigravity.');

  const choice = parseProviderChoice(input.provedor ?? (profession ? 'auto' : undefined));
  if (!choice) throw new DelegationError('provedor deve ser auto, claude, codex ou antigravity.');
  const task = String(input.tarefa ?? '').trim();
  if (!task) throw new DelegationError('Descreva a tarefa.');
  if (task.length > 20_000) throw new DelegationError('A tarefa passou de 20 mil caracteres: resuma e aponte arquivos.');
  if (depthOf(parent) >= MAX_DEPTH) throw new DelegationError(`Um subagente de subagente não delega de novo (no máximo ${MAX_DEPTH} níveis).`);
  const room = store.rooms.get(parent.roomId);
  if (!room) throw new DelegationError('Sala não encontrada.');
  const wanted = String(input.projeto ?? '').trim().toLowerCase();
  const project = wanted ? room.projects?.find((p) => p.id === wanted || p.name.toLowerCase() === wanted) : projectOf(room, parent.projectId);
  if (!project) throw new DelegationError(`Projeto "${input.projeto}" não está na sala. Projetos: ${(room.projects ?? []).map((p) => p.name).join(', ')}.`);
  const maxChildren = parent.role === 'master' ? (project.orchestration?.maxWorkers ?? MASTER_MAX_CHILDREN) : MAX_CHILDREN;
  const open = [...store.agents.values()].filter((a) => a.delegatedBy?.id === parentId && a.status !== 'exited');
  if (open.length >= maxChildren) throw new DelegationError(`Você já tem ${open.length} subagentes abertos (máximo ${maxChildren}). Espere ou encerre um concluído.`);
  const scope = parseScope(input.escopo);

  let kind: DelegateKind;
  let diet: DietLevel | undefined;
  let routingReason: string | undefined;
  if (choice === 'auto') {
    const decision = chooseProvider(await providerQuotas(), { now: Date.now(), profession: professionId, excludeProvider });
    if (!decision.chosen) throw new DelegationError(decision.reason);
    kind = decision.chosen;
    diet = decision.diet;
    routingReason = decision.reason;
  } else {
    kind = choice;
    if (profession) {
      const quotas = await providerQuotas();
      const cand = chooseProvider(quotas, { now: Date.now(), profession: professionId }).candidates.find((c) => c.kind === kind);
      diet = cand?.diet ?? profession.diet;
    }
  }

  const useWorktree = typeof input.worktree === 'boolean' ? input.worktree : (profession?.defaultWorktree ?? false);
  const existingNames = [...store.agents.values()].filter((a) => a.roomId === room.id).map((a) => a.name);
  const chosenName =
    typeof input.nome === 'string' && input.nome.trim()
      ? input.nome.trim()
      : professionId
        ? professionName(professionId, existingNames)
        : undefined;

  const parentKind = kindOf(parent);
  const brief = delegationBrief({
    parentName: parent.name,
    parentKind,
    project: projectOf(room, parent.projectId).name,
    cwd: parent.cwd,
    task,
    prompts: recentPrompts(parent),
    todos: (parent.todos ?? []).filter((t) => t.status !== 'completed').map((t) => t.content),
    activity: parent.activity,
    branch: parent.worktreeBranch,
    nowFile: nowFile(room.id),
    memory: memoryFor(kind),
    memoryScope: memoryScope(project.path),
    profession,
    diet,
    scope,
  });
  const child = await createAgent(room.id, {
    kind,
    projectId: project.id,
    worktree: useWorktree,
    name: chosenName,
    // Antes de o processo abrir: a tarefa espera o primeiro SessionStart dele.
    setup: (a) => {
      a.delegatedBy = { id: parent.id, name: parent.name };
      if (parent.role === 'master') a.role = 'worker';
      if (scope) a.scope = scope;
      if (professionId) {
        a.profession = professionId;
        recordSessionProfession(a.sessionId, professionId);
      }
      setPendingDossier(a.id, a.sessionId, brief, delegationPrompt(parent.name, profession, kind));
      delegations.set(a.id, { parentId: parent.id, asked: 1, answered: 0, queue: [] });
    },
  });
  const roleTag = profession ? ` [${profession.codename}/${profession.id}]` : '';
  store.log(parent.id, `Delegou a ${child.name}${roleTag} (${KIND_LABEL[kind]}): ${task.replace(/\s+/g, ' ').slice(0, 120)}`, 'system');
  store.log(child.id, `${child.name} recebeu uma tarefa de ${parent.name}`, 'system');
  const extras = [
    profession ? `profissão ${profession.label}` : '',
    routingReason ? routingReason : '',
    diet && diet !== 'off' ? `token-diet ${diet}` : '',
  ].filter(Boolean);
  return `Subagente ${child.name} (${KIND_LABEL[kind]}, id ${child.id}) aberto no projeto ${project.name}${child.worktreeBranch ? `, branch ${child.worktreeBranch}` : ''}${extras.length ? ` — ${extras.join('; ')}` : ''}. Chame aguardar com esse id para receber a resposta final.`;
}

function stateOf(child: Agent | undefined, d: Delegation): ChildState {
  if (!child || child.status === 'exited') return 'saiu';
  if (d.answered >= d.asked && !d.queue.length && child.status !== 'working') return 'terminou';
  if (child.status === 'waiting') return 'esperando aprovação';
  return 'trabalhando';
}

function viewOf(childId: string, d: Delegation): ChildView {
  const child = store.agents.get(childId);
  return {
    id: childId,
    name: child?.name ?? childId,
    kind: child ? kindOf(child) : 'claude',
    state: stateOf(child, d),
    activity: child?.activity,
    reply: d.reply,
    replyFile: replyFile(childId),
  };
}

function own(parentId: string, childId: unknown): Delegation {
  const id = String(childId ?? '').trim();
  const d = delegations.get(id);
  if (!d || d.parentId !== parentId) throw new DelegationError(`Nenhum subagente seu com o id "${id}". Chame aguardar sem id para ver a lista.`);
  return d;
}

/** Os subagentes de quem pede, um por linha. */
function listText(parentId: string): string {
  const mine = [...delegations.entries()].filter(([, d]) => d.parentId === parentId);
  if (!mine.length) return 'Você não tem subagentes.';
  return mine
    .map(([id, d]) => {
      const v = viewOf(id, d);
      return `- ${v.id}: ${v.name} (${KIND_LABEL[v.kind]}), ${v.state}`;
    })
    .join('\n');
}

/** Espera um ou vários subagentes terminarem (ou pedirem aprovação, ou saírem), até `segundos`. */
export async function waitChild(
  parentId: string,
  childId: unknown,
  seconds?: unknown,
  opts: { ids?: unknown; any?: unknown } = {},
): Promise<string> {
  const idList = Array.isArray(opts.ids) ? opts.ids.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
  if (idList.length) {
    const entries = [...new Set(idList)].map((id) => ({ id, d: own(parentId, id) }));
    const waitAny = opts.any !== false;
    const ms = Math.max(0, Math.min(WAIT_MAX_S, Number(seconds ?? WAIT_DEFAULT_S) || 0)) * 1000;
    const ready = () => {
      const states = entries.map(({ id, d }) => viewOf(id, d).state);
      return waitAny ? states.some((s) => s !== 'trabalhando') : states.every((s) => s !== 'trabalhando');
    };
    if (!ready() && ms > 0) {
      await new Promise<void>((resolve) => {
        const watched = new Set(entries.map((e) => e.id));
        const done = () => {
          clearTimeout(timer);
          store.off('msg', onMsg);
          for (const id of watched) replies.off(id, check);
          resolve();
        };
        const check = () => {
          if (ready()) done();
        };
        const onMsg = (msg: { t: string; agent?: Agent; id?: string }) => {
          if ((msg.agent?.id && watched.has(msg.agent.id)) || (msg.id && watched.has(msg.id))) check();
        };
        const timer = setTimeout(done, ms);
        store.on('msg', onMsg);
        for (const id of watched) replies.on(id, check);
      });
    }
    return entries.map(({ id, d }) => childText(viewOf(id, d))).join('\n\n---\n\n');
  }

  if (childId === undefined || childId === null || childId === '') return listText(parentId);
  const d = own(parentId, childId);
  const id = String(childId).trim();
  const ms = Math.max(0, Math.min(WAIT_MAX_S, Number(seconds ?? WAIT_DEFAULT_S) || 0)) * 1000;
  if (viewOf(id, d).state === 'trabalhando' && ms > 0) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        store.off('msg', onMsg);
        replies.off(id, check);
        resolve();
      };
      const check = () => {
        if (viewOf(id, d).state !== 'trabalhando') done();
      };
      const onMsg = (msg: { t: string; agent?: Agent; id?: string }) => {
        if (msg.agent?.id === id || msg.id === id) check();
      };
      const timer = setTimeout(done, ms);
      store.on('msg', onMsg);
      replies.on(id, check);
    });
  }
  return childText(viewOf(id, d));
}

/** Verificação determinística de escopo e git do worktree de um worker (0 tokens de modelo). */
export async function verifyScope(parentId: string, childId: unknown): Promise<string> {
  own(parentId, childId);
  const id = String(childId).trim();
  const child = store.agents.get(id);
  if (!child) throw new DelegationError(`Subagente "${id}" não encontrado.`);
  const room = store.rooms.get(child.roomId);
  if (!room) throw new DelegationError('Sala não encontrada.');
  const project = projectOf(room, child.projectId);
  const git = await gitInfo(child.cwd);
  const workingFiles = (git.files ?? []).map((f) => f.path);
  const branchFiles = (git.branchFiles ?? []).map((f) => f.path);
  const allFiles = [...new Set([...workingFiles, ...branchFiles])];
  const scope = checkScope(allFiles, child.scope);

  const lines = [`# Verificação de escopo: ${child.name} (id ${child.id})`];
  lines.push(`- Branch: ${git.branch ?? '(sem git)'}${child.worktreeBranch ? ` (worktree)` : ''}`);
  if (child.worktreeBranch) {
    try {
      const st = await worktreeStatus(child, { ...room, path: project.path });
      lines.push(`- Worktree vs ${st.target ?? 'sala'}: +${st.ahead} commit(s), -${st.behind} atrás, ${st.dirty} não commitado(s)`);
      if (st.conflicts?.length) lines.push(`- CONFLITOS previstos: ${st.conflicts.join(', ')}`);
      else lines.push(`- Conflitos previstos: nenhum`);
      if (st.pr) lines.push(`- PR: ${st.pr}`);
    } catch (err) {
      lines.push(`- Worktree: ${(err as Error).message}`);
    }
  } else {
    lines.push(`- Arquivos não commitados: ${workingFiles.length}`);
  }
  lines.push(`- Escopo: ${scope.ok ? 'OK' : 'VIOLAÇÃO DETECTADA'}`);
  if (scope.outsideAllow.length) lines.push(`  - Fora do permitido: ${scope.outsideAllow.join(', ')}`);
  if (scope.hitForbid.length) lines.push(`  - Em área proibida: ${scope.hitForbid.join(', ')}`);
  if (child.scope?.doneCriteria) lines.push(`- Critério de pronto: ${child.scope.doneCriteria}`);
  lines.push(`- Arquivos alterados (${allFiles.length}): ${allFiles.length ? allFiles.slice(0, 30).join(', ') : '(nenhum)'}`);
  return lines.join('\n');
}

/** Encerra o PTY de um worker concluído (liberando vaga no Mestre) sem apagar o worktree. */
export async function closeWorker(parentId: string, childId: unknown): Promise<string> {
  own(parentId, childId);
  const id = String(childId).trim();
  const child = store.agents.get(id);
  if (!child) throw new DelegationError(`Subagente "${id}" não encontrado.`);
  await stopAgent(id);
  store.log(parentId, `Encerrou o worker ${child.name} (id ${id})`, 'system');
  return `Worker ${child.name} (id ${id}) encerrado${child.worktreeBranch ? ` (branch ${child.worktreeBranch} preservada)` : ''}.`;
}

/** Integra o worktree de um worker (merge na branch da sala ou PR) — exclusivo do Mestre. */
export async function integrateWorker(
  parentId: string,
  childId: unknown,
  args: { acao?: unknown; titulo?: unknown; corpo?: unknown } = {},
): Promise<string> {
  const parent = store.agents.get(parentId);
  if (parent?.role !== 'master') throw new DelegationError('Só o Agente Mestre (Odin) pode integrar worktrees.');
  own(parentId, childId);
  const id = String(childId).trim();
  const child = store.agents.get(id);
  if (!child?.worktreeBranch) throw new DelegationError('Este worker não trabalha num worktree.');
  const room = store.rooms.get(child.roomId);
  if (!room) throw new DelegationError('Sala não encontrada.');
  const projectRoom = { ...room, path: projectOf(room, child.projectId).path };
  const acao = String(args.acao ?? '').trim().toLowerCase();
  if (acao !== 'merge' && acao !== 'pr') throw new DelegationError('acao deve ser "merge" ou "pr".');
  try {
    if (acao === 'merge') {
      const { target } = await mergeWorktree(child, projectRoom);
      store.log(parentId, `Integrou ${child.worktreeBranch} (${child.name}) em ${target}`, 'system');
      return `Branch ${child.worktreeBranch} (${child.name}) integrada em ${target}.`;
    }
    const st = await worktreeStatus(child, projectRoom);
    const title = String(args.titulo ?? '').trim() || st.suggestion.title;
    const body = String(args.corpo ?? '').trim() || st.suggestion.body;
    const { url } = await openPr(child, projectRoom, title, body);
    store.patchAgent(child.id, { worktreePr: url });
    store.log(parentId, `PR aberto para ${child.name}: ${url}`, 'system');
    return `PR aberto para ${child.name} (${child.worktreeBranch}): ${url}`;
  } catch (err) {
    if (err instanceof WorktreeError) throw new DelegationError(err.message);
    throw err;
  }
}

/** Mais uma mensagem para o subagente (digitada agora, ou quando ele terminar a vez). */
export function sendToChild(parentId: string, childId: unknown, message: unknown): string {
  const d = own(parentId, childId);
  const id = String(childId).trim();
  const text = String(message ?? '').replace(/\s+/g, ' ').trim();
  if (!text) throw new DelegationError('Escreva a mensagem.');
  const child = store.agents.get(id);
  if (!child || child.status === 'exited' || !isRunning(id)) throw new DelegationError(`${child?.name ?? id} saiu do escritório.`);
  const parent = store.agents.get(parentId);
  d.queue.push(`[AI Office] ${parent?.name ?? 'Quem delegou'} diz: ${text.slice(0, 4000)}`);
  d.asked++;
  flush(id, d);
  return `Mensagem ${d.queue.length ? 'na fila (ele termina a vez e já lê)' : 'entregue'} para ${child.name}. Chame aguardar para a resposta.`;
}

function flush(childId: string, d: Delegation) {
  const child = store.agents.get(childId);
  if (!child || !d.queue.length || !isRunning(childId)) return;
  if (child.status !== 'idle' && child.status !== 'done') return;
  const text = d.queue.shift()!;
  store.patchAgent(childId, { status: 'working', activity: 'Lendo a mensagem de quem delegou…', attentionAt: undefined });
  writeInput(childId, text);
  setTimeout(() => writeInput(childId, '\r'), ENTER_DELAY_MS);
}

/** Hook Stop do subagente: guarda a resposta final para quem pediu e digita a próxima da fila. */
export function onDelegateStop(childId: string, payload: Record<string, unknown>) {
  const d = delegations.get(childId);
  if (!d) return;
  const reply = replyFrom(payload);
  if (reply) {
    d.reply = reply;
    try {
      fs.mkdirSync(CONTEXT_DIR, { recursive: true });
      fs.writeFileSync(replyFile(childId), `${reply}\n`);
    } catch {}
  }
  d.answered++;
  const parent = store.agents.get(d.parentId);
  if (parent) store.log(parent.id, `${store.agents.get(childId)?.name ?? 'O subagente'} terminou a tarefa delegada`, 'system');
  flush(childId, d);
  replies.emit(childId);
}

/**
 * Transfere um worker (ex.: atingiu rate limit ou cota baixa) para outro provedor preservando
 * a mesma pasta/worktree/branch, a profissão Asgard, o escopo e o dossiê completo da conversa.
 */
export async function transferWorker(
  parentId: string,
  childId: unknown,
  args: { provedor?: unknown; tarefa?: unknown } = {},
): Promise<string> {
  const parent = store.agents.get(parentId);
  if (parent?.role !== 'master') throw new DelegationError('Só o Agente Mestre (Odin) pode transferir workers.');
  own(parentId, childId);
  const id = String(childId).trim();
  const oldChild = store.agents.get(id);
  if (!oldChild) throw new DelegationError(`Subagente "${id}" não encontrado.`);
  const room = store.rooms.get(oldChild.roomId);
  if (!room) throw new DelegationError('Sala não encontrada.');
  const project = projectOf(room, oldChild.projectId);
  const oldKind = kindOf(oldChild);

  const choice = parseProviderChoice(args.provedor ?? 'auto');
  if (!choice) throw new DelegationError('provedor deve ser auto, claude, codex ou antigravity.');

  let targetKind: DelegateKind;
  let diet: DietLevel | undefined;
  let routingReason: string | undefined;
  const quotas = await providerQuotas();
  if (choice === 'auto') {
    const decision = chooseProvider(quotas, { now: Date.now(), profession: oldChild.profession, excludeProvider: oldKind });
    if (!decision.chosen) throw new DelegationError(decision.reason);
    if (decision.chosen === oldKind) {
      throw new DelegationError(`Nenhum outro provedor além de ${KIND_LABEL[oldKind]} está disponível ou com cota livre para transferência.`);
    }
    targetKind = decision.chosen;
    diet = decision.diet;
    routingReason = decision.reason;
  } else {
    targetKind = choice;
    const cand = chooseProvider(quotas, { now: Date.now(), profession: oldChild.profession }).candidates.find((c) => c.kind === targetKind);
    diet = cand?.diet ?? (oldChild.profession ? PROFESSIONS[oldChild.profession].diet : undefined);
  }

  // Monta o dossiê sem gastar modelo e encerra o PTY antigo preservando o worktree.
  const dossier = await buildDossier(oldChild);
  await stopAgent(oldChild.id);

  const profession = oldChild.profession ? PROFESSIONS[oldChild.profession] : undefined;
  const continuation =
    String(args.tarefa ?? '').trim() ||
    `Continue exatamente de onde ${oldChild.name} (${KIND_LABEL[oldKind]}) parou nesta mesma pasta/branch. Leia o dossiê abaixo antes de agir e conclua a tarefa respeitando o escopo.`;

  const brief = `${delegationBrief({
    parentName: parent.name,
    parentKind: kindOf(parent),
    project: project.name,
    cwd: oldChild.cwd,
    task: continuation,
    prompts: recentPrompts(parent),
    todos: (oldChild.todos ?? []).filter((t) => t.status !== 'completed').map((t) => t.content),
    activity: oldChild.activity,
    branch: oldChild.worktreeBranch,
    nowFile: nowFile(room.id),
    memory: memoryFor(targetKind),
    memoryScope: memoryScope(project.path),
    profession,
    diet,
    scope: oldChild.scope,
  })}\n\n---\n\n${dossier}`;

  const nextChild = await createAgent(room.id, {
    kind: targetKind,
    projectId: project.id,
    name: oldChild.name,
    profession: oldChild.profession,
    role: 'worker',
    reuseWorktree: { cwd: oldChild.cwd, branch: oldChild.worktreeBranch, pr: oldChild.worktreePr },
    setup: (a) => {
      a.delegatedBy = { id: parent.id, name: parent.name };
      a.role = 'worker';
      if (oldChild.scope) a.scope = oldChild.scope;
      if (oldChild.profession) {
        a.profession = oldChild.profession;
        recordSessionProfession(a.sessionId, oldChild.profession);
      }
      setPendingDossier(a.id, a.sessionId, brief, delegationPrompt(parent.name, profession, targetKind));
      delegations.set(a.id, { parentId: parent.id, asked: 1, answered: 0, queue: [] });
    },
  });

  store.log(parent.id, `Transferiu ${oldChild.name} de ${KIND_LABEL[oldKind]} para ${KIND_LABEL[targetKind]} (id ${nextChild.id})`, 'system');
  store.log(nextChild.id, `${nextChild.name} assumiu a continuação de ${KIND_LABEL[oldKind]} com dossiê`, 'system');
  const note = [routingReason, diet && diet !== 'off' ? `token-diet ${diet}` : ''].filter(Boolean).join('; ');
  return `Worker ${nextChild.name} transferido de ${KIND_LABEL[oldKind]} para ${KIND_LABEL[targetKind]} (novo id ${nextChild.id})${nextChild.worktreeBranch ? `, mantendo branch ${nextChild.worktreeBranch}` : ''}${note ? ` — ${note}` : ''}. Use aguardar com id ${nextChild.id}.`;
}

/** As ferramentas do MCP do escritório: o texto que volta para o agente. */
export async function delegationTool(agentId: string, tool: string, args: Record<string, unknown>): Promise<string> {
  switch (tool) {
    case 'cotas':
      return quotasReport(args);
    case 'delegar':
      return delegate(agentId, args);
    case 'aguardar':
      return waitChild(agentId, args.id, args.segundos, { ids: args.ids, any: args.qualquer });
    case 'enviar':
      return sendToChild(agentId, args.id, args.mensagem);
    case 'verificar_escopo':
      return verifyScope(agentId, args.id);
    case 'encerrar_worker':
      return closeWorker(agentId, args.id);
    case 'transferir_worker':
      return transferWorker(agentId, args.id, args);
    case 'integrar_worker':
      return integrateWorker(agentId, args.id, args);
    default:
      throw new DelegationError(`Ferramenta desconhecida: ${tool}`);
  }
}
