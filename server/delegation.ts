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
} from '../shared/delegation.ts';
import type { Agent } from '../shared/types.ts';
import { createAgent, isRunning, nowFile, writeInput } from './agents.ts';
import { CONTEXT_DIR, digestOf, setPendingDossier, tailLines, transcriptOf } from './context.ts';
import { replyFrom } from './incidents.ts';
import { agyHasMemory, claudeWiring, codexMemory } from './memory.ts';
import { projectOf } from './projects.ts';
import { store } from './store.ts';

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
  return claudeWiring().mcp;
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
}

/** Abre o subagente na sala de quem pediu, com a tarefa pronta para o primeiro SessionStart. */
export async function delegate(parentId: string, input: DelegateInput): Promise<string> {
  const parent = store.agents.get(parentId);
  if (!parent || parent.kind === 'shell') throw new DelegationError('Só um agente do escritório pode delegar.');
  const kind = parseKind(input.provedor);
  if (!kind) throw new DelegationError('provedor deve ser claude, codex ou antigravity.');
  const task = String(input.tarefa ?? '').trim();
  if (!task) throw new DelegationError('Descreva a tarefa.');
  if (task.length > 20_000) throw new DelegationError('A tarefa passou de 20 mil caracteres: resuma e aponte arquivos.');
  if (depthOf(parent) >= MAX_DEPTH) throw new DelegationError(`Um subagente de subagente não delega de novo (no máximo ${MAX_DEPTH} níveis).`);
  const open = [...store.agents.values()].filter((a) => a.delegatedBy?.id === parentId && a.status !== 'exited');
  if (open.length >= MAX_CHILDREN) throw new DelegationError(`Você já tem ${open.length} subagentes abertos (máximo ${MAX_CHILDREN}). Espere um terminar.`);
  const room = store.rooms.get(parent.roomId);
  if (!room) throw new DelegationError('Sala não encontrada.');
  const wanted = String(input.projeto ?? '').trim().toLowerCase();
  const project = wanted ? room.projects?.find((p) => p.id === wanted || p.name.toLowerCase() === wanted) : projectOf(room, parent.projectId);
  if (!project) throw new DelegationError(`Projeto "${input.projeto}" não está na sala. Projetos: ${(room.projects ?? []).map((p) => p.name).join(', ')}.`);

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
  });
  const child = await createAgent(room.id, {
    kind,
    projectId: project.id,
    worktree: input.worktree === true,
    name: typeof input.nome === 'string' ? input.nome : undefined,
    // Antes de o processo abrir: a tarefa espera o primeiro SessionStart dele.
    setup: (a) => {
      a.delegatedBy = { id: parent.id, name: parent.name };
      setPendingDossier(a.id, a.sessionId, brief, delegationPrompt(parent.name));
      delegations.set(a.id, { parentId: parent.id, asked: 1, answered: 0, queue: [] });
    },
  });
  store.log(parent.id, `Delegou a ${child.name} (${KIND_LABEL[kind]}): ${task.replace(/\s+/g, ' ').slice(0, 120)}`, 'system');
  store.log(child.id, `${child.name} recebeu uma tarefa de ${parent.name}`, 'system');
  return `Subagente ${child.name} (${KIND_LABEL[kind]}, id ${child.id}) aberto no projeto ${project.name}${child.worktreeBranch ? `, branch ${child.worktreeBranch}` : ''}. Chame aguardar com esse id para receber a resposta final.`;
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

/** Espera o subagente terminar (ou pedir aprovação, ou sair), até `segundos`. */
export async function waitChild(parentId: string, childId: unknown, seconds?: unknown): Promise<string> {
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

/** As ferramentas do MCP do escritório: o texto que volta para o agente. */
export async function delegationTool(agentId: string, tool: string, args: Record<string, unknown>): Promise<string> {
  switch (tool) {
    case 'delegar':
      return delegate(agentId, args);
    case 'aguardar':
      return waitChild(agentId, args.id, args.segundos);
    case 'enviar':
      return sendToChild(agentId, args.id, args.mensagem);
    default:
      throw new DelegationError(`Ferramenta desconhecida: ${tool}`);
  }
}
