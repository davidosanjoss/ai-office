// Regras de decisão da interface, sem DOM, para poderem ser testadas.

import type { ActivityEvent, Agent, FileChange, Floor, Incident, IncidentMessage, MemoryStatus, Project, Room, WorktreeStatus } from '../shared/types.ts';
import { canDeleteBranch } from '../shared/worktree.ts';
import type { ObsidianStatus } from '../shared/obsidian.ts';
import type { PendingRequest, Question } from '../shared/permissions.ts';
import { elapsed, shellStage } from '../shared/live.ts';
import { modelsForAgent, modelsLabel } from '../shared/models.ts';
import { PLAN_STALE_MS, PROVIDER_LABEL, type PlanUsage, type ProviderSession, type UsageRow, type UsageSummary, dayKey, formatTokens, formatUsd, totalTokens } from '../shared/usage.ts';
import type { ContextPolicy, ReturnChoice } from '../shared/context.ts';

/** Depois da última tecla, quanto esperar antes de trocar de terminal sozinho. */
export const TYPING_GRACE_MS = 3500;
/** Um agente parado sem você digitar nele por esse tempo libera o foco automático. */
export const IDLE_RELEASE_MS = 20_000;

export function roomAgents(agents: Agent[], roomId?: string): Agent[] {
  return agents.filter((a) => a.roomId === roomId).sort((a, b) => a.createdAt - b.createdAt);
}

/** Funcionários do escritório: terminais comuns só aparecem como abas. */
export function officeAgents(agents: Agent[]): Agent[] {
  return agents.filter((a) => a.kind !== 'shell');
}

export function needsAttention(a: Agent): boolean {
  return (a.status === 'done' || a.status === 'waiting') && !!a.attentionAt;
}

/** Agentes que terminaram ou pediram aprovação, do mais antigo para o mais novo. */
export function attentionQueue(agents: Agent[]): Agent[] {
  return agents.filter(needsAttention).sort((a, b) => a.attentionAt! - b.attentionAt!);
}

export interface FocusInput {
  agents: Agent[];
  selectedId?: string;
  enabled: boolean;
  now: number;
  lastKeyAt: number;
  selectedAt: number;
  /** O explorador de arquivos está aberto: você está lendo ou editando código. */
  exploring?: boolean;
}

/**
 * Para quem o foco automático deve ir agora, ou undefined para ficar onde está.
 * Só troca quando o agente atual não precisa de você: está trabalhando, encerrado,
 * abrindo, ou parado há um tempo sem você digitar. Nunca troca enquanto você digita
 * nem enquanto você lê um agente que acabou de terminar, nem com o explorador aberto (trocar de
 * agente o esconderia no meio da edição).
 */
export function nextAutoFocus(f: FocusInput): string | undefined {
  if (!f.enabled || f.exploring || f.now - f.lastKeyAt < TYPING_GRACE_MS) return undefined;
  const current = f.agents.find((a) => a.id === f.selectedId);
  if (current) {
    const quietFor = f.now - Math.max(f.lastKeyAt, f.selectedAt);
    const free = current.status === 'working' || current.status === 'exited' || current.status === 'starting';
    if (!free && !(current.status === 'idle' && quietFor > IDLE_RELEASE_MS)) return undefined;
  }
  return attentionQueue(f.agents).find((a) => a.id !== f.selectedId)?.id;
}

/** Status entrou agora em "terminou" ou "pediu aprovação" (para avisar uma vez só). */
export function becameAttention(prev: Agent | undefined, next: Agent): boolean {
  const needs = next.status === 'done' || next.status === 'waiting';
  return needs && prev?.status !== next.status;
}

export function exitedMessage(a: Agent): string {
  if (a.kind === 'shell') return `${a.name} foi encerrado quando o servidor reiniciou.`;
  if (a.activity.startsWith('Não conseguiu abrir')) return `${a.name} ${a.activity.charAt(0).toLowerCase()}${a.activity.slice(1)}`;
  const code = a.exitCode !== undefined ? ` (código ${a.exitCode})` : '';
  return `${a.name} saiu do escritório${code}. A conversa continua salva.`;
}

export function resumeLabel(a: Agent): string {
  return a.kind === 'shell' ? 'Reabrir terminal' : 'Retomar conversa';
}

// ---------- contexto grande (shared/context.ts) ----------

/** O que o servidor responde em /api/agents/:id/contexto. */
export interface ContextInfo {
  policy: ContextPolicy;
  choice: ReturnChoice;
  tokens?: number;
  lastAt?: number;
  costs?: { retomar: number; nova: number };
}

/** Uma ação do aviso: o rótulo do botão e o que ele faz. */
export interface ContextAction {
  label: string;
  action: 'nova' | 'retomar' | 'dispensar';
}

/** Há quanto tempo, em palavras curtas: "40 min", "3 h", "2 dias". */
export function agoText(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} dias`;
}

/**
 * Aviso de contexto grande com o cache frio, na volta de um agente: o texto e os botões, o
 * principal primeiro (a sessão nova com resumo). Parado mas aberto, o aviso aparece só se você
 * não dispensou para esta mesma última resposta. undefined = nada a avisar.
 */
export function contextNotice(a: Agent, info: ContextInfo | undefined, now: number, dismissedAt?: number): { text: string; actions: ContextAction[] } | undefined {
  if (a.kind === 'shell' || !info || info.choice === 'retomar' || !info.tokens || !info.lastAt) return undefined;
  const exited = a.status === 'exited';
  if (!exited && (!['idle', 'done'].includes(a.status) || dismissedAt === info.lastAt)) return undefined;
  const size = `A conversa tem ${formatTokens(info.tokens)} tokens e o cache expirou há ${agoText(now - info.lastAt)}`;
  const costs = info.costs ? `: continuar nela relê tudo (~${formatUsd(info.costs.retomar)} na próxima mensagem); a sessão nova começa com ~${formatUsd(info.costs.nova)}` : '';
  const how = ' A sessão nova recebe o resumo do escritório e o caminho do transcript antigo.';
  const text = `${exited ? `${exitedMessage(a)} ` : ''}${size}${costs}.${how}`;
  return {
    text,
    actions: [
      { label: 'Sessão nova com resumo', action: 'nova' },
      exited ? { label: 'Retomar inteira', action: 'retomar' } : { label: 'Continuar nesta', action: 'dispensar' },
    ],
  };
}

// ---------- andares ----------

/** Id do térreo na navegação: ele não é um Floor salvo, é a entrada do prédio. */
export const TERREO = 'terreo';

export function roomsOnFloor(rooms: Room[], floorId: string): Room[] {
  return floorId === TERREO ? [] : rooms.filter((r) => r.floorId === floorId);
}

export function agentsOnFloor(agents: Agent[], rooms: Room[], floorId: string): Agent[] {
  const ids = new Set(roomsOnFloor(rooms, floorId).map((r) => r.id));
  return agents.filter((a) => ids.has(a.roomId));
}

/** Andar de um agente (pela sala dele). */
export function floorOfAgent(agent: Agent | undefined, rooms: Room[]): string | undefined {
  return agent ? rooms.find((r) => r.id === agent.roomId)?.floorId : undefined;
}

/** Quantos agentes precisam de você em cada andar: a bolinha no botão do elevador. */
export function attentionByFloor(agents: Agent[], rooms: Room[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const a of attentionQueue(agents)) {
    const f = floorOfAgent(a, rooms);
    if (f) out.set(f, (out.get(f) ?? 0) + 1);
  }
  return out;
}

/** Ordem do elevador, de baixo para cima: térreo e depois os andares pela ordem. */
export function elevatorStops(floors: Floor[]): string[] {
  return [TERREO, ...[...floors].sort((a, b) => a.order - b.order).map((f) => f.id)];
}

/** Próxima parada subindo (+1) ou descendo (-1); fica onde está nas pontas. */
export function nextStop(floors: Floor[], current: string, dir: 1 | -1): string {
  const stops = elevatorStops(floors);
  const i = stops.indexOf(current);
  if (i < 0) return stops[Math.min(1, stops.length - 1)];
  return stops[Math.max(0, Math.min(stops.length - 1, i + dir))];
}

// ---------- barra lateral e contadores ----------

export interface Counters {
  salas: number;
  /** Agentes do Claude (terminais comuns não contam). */
  agentes: number;
  trabalhando: number;
  /** Ajudantes (subagentes) trabalhando agora. */
  ajudantes: number;
  /** Terminais comuns abertos. */
  terminais: number;
  precisam: number;
}

export function officeCounters(rooms: Room[], agents: Agent[]): Counters {
  const claude = agents.filter((a) => a.kind !== 'shell');
  return {
    salas: rooms.length,
    agentes: claude.length,
    trabalhando: claude.filter((a) => a.status === 'working').length,
    ajudantes: claude.reduce((n, a) => n + (a.subagents ?? 0), 0),
    terminais: agents.filter((a) => a.kind === 'shell' && a.status !== 'exited').length,
    precisam: attentionQueue(agents).length,
  };
}

export interface DirectoryFloor {
  floor: Floor;
  rooms: { room: Room; agents: Agent[] }[];
}

/** Sem acento e sem maiúsculas: "Vitória" acha "vitoria". */
export function normalize(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/**
 * Árvore da barra lateral: andares → salas → agentes (só os do Claude), filtrada pela busca.
 * A busca olha o nome do andar, da sala e do agente e o que o agente está fazendo; achar um andar
 * ou uma sala mostra tudo o que está dentro dele.
 */
export function directoryTree(floors: Floor[], rooms: Room[], agents: Agent[], query = ''): DirectoryFloor[] {
  const q = normalize(query.trim());
  const hit = (text: string) => !q || normalize(text).includes(q);
  const out: DirectoryFloor[] = [];
  for (const floor of [...floors].sort((a, b) => a.order - b.order)) {
    const floorHit = hit(floor.name);
    const list = [];
    for (const room of rooms.filter((r) => r.floorId === floor.id).sort((a, b) => a.name.localeCompare(b.name))) {
      const inRoom = roomAgents(agents, room.id).filter((a) => a.kind !== 'shell');
      const roomHit = floorHit || hit(room.name);
      const matching = roomHit ? inRoom : inRoom.filter((a) => hit(a.name) || hit(a.activity));
      if (roomHit || matching.length) list.push({ room, agents: matching });
    }
    if (floorHit || list.length) out.push({ floor, rooms: list });
  }
  return out;
}

// ---------- sala de guerra ----------

/** Quantas salas de guerra o andar tem (ausente = 1). */
export function warRoomsOf(floor: Floor | undefined): number {
  return floor?.warRooms ?? 1;
}

export function incidentAt(incidents: Incident[], floorId: string, slot: number): Incident | undefined {
  return incidents.find((i) => i.floorId === floorId && i.slot === slot);
}

/** Participantes que ainda existem, na ordem em que entraram: são as abas da sala de guerra. */
export function incidentAgents(incident: Incident | undefined, agents: Agent[]): Agent[] {
  if (!incident) return [];
  return incident.participants.map((id) => agents.find((a) => a.id === id)).filter((a): a is Agent => !!a);
}

/** Abas da sala de guerra: os participantes e, depois, os terminais comuns dela. */
export function warTabs(incident: Incident | undefined, agents: Agent[]): Agent[] {
  if (!incident) return [];
  const shells = agents.filter((a) => a.kind === 'shell' && a.incidentId === incident.id).sort((a, b) => a.createdAt - b.createdAt);
  return [...incidentAgents(incident, agents), ...shells];
}

/** Abas de uma sala de projeto: o terminal da sala de guerra que abriu nesta pasta fica só nas abas de lá. */
export function roomTabs(agents: Agent[], roomId?: string): Agent[] {
  return roomAgents(agents, roomId).filter((a) => !(a.kind === 'shell' && a.incidentId));
}

/** Quem pode ser chamado para a sala de guerra: agentes do Claude do andar que não estão em outra. */
export function incidentCandidates(agents: Agent[], rooms: Room[], floorId: string): Agent[] {
  return agentsOnFloor(agents, rooms, floorId)
    .filter((a) => a.kind !== 'shell' && !a.incidentId)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Quem falou, como aparece no chat: "Você", "Ana · gateway", "Sala". */
export function chatAuthor(m: IncidentMessage, agents: Agent[], rooms: Room[]): string {
  if (m.kind === 'voce') return 'Você';
  if (m.kind === 'sistema') return 'Sala';
  const a = agents.find((x) => x.id === m.agentId);
  const who = a ? `${a.name} · ${rooms.find((r) => r.id === a.roomId)?.name ?? '?'}` : 'Agente que saiu';
  return m.kind === 'repasse' ? `Repasse de ${who}` : who;
}

/** O botão "compartilhar com a sala" só aparece na resposta de um agente, quando há mais alguém na sala. */
export function canShare(m: IncidentMessage, incident: Incident): boolean {
  return m.kind === 'agente' && !!m.agentId && incident.participants.some((id) => id !== m.agentId);
}

/** Só a sala de guerra de cima, vazia, pode ser tirada, e o andar fica sempre com pelo menos uma. */
export function canRemoveWarRoom(floor: Floor | undefined, slot: number, incidents: Incident[]): boolean {
  const n = warRoomsOf(floor);
  return !!floor && n > 1 && slot === n - 1 && !incidentAt(incidents, floor.id, slot);
}

/** Um botão do worktree: o texto e, quando não dá para usar, o motivo (vira a dica do botão). */
export interface WorktreeButton {
  label: string;
  disabled?: string;
}

/** O que os botões do worktree mostram, e por que cada um está desligado. */
export function worktreeActions(st: WorktreeStatus): {
  pr: WorktreeButton;
  merge: WorktreeButton;
  remove: WorktreeButton;
  summary: string;
  warnings: string[];
} {
  const target = st.target ?? 'a sala';
  const commits = (n: number) => `${n} commit${n === 1 ? '' : 's'}`;
  const pr: WorktreeButton = st.pr
    ? { label: 'Enviar para o PR', disabled: st.pushed ? 'O PR já tem todos os commits' : undefined }
    : {
        label: 'Abrir PR',
        disabled: !st.remote ? 'O repositório não tem o remoto "origin"' : !st.ahead && !st.pushed ? `Nenhum commit novo em relação a ${target}` : undefined,
      };
  const merge: WorktreeButton = {
    label: `Trazer para ${target}`,
    disabled: !st.target
      ? 'A pasta da sala não está numa branch'
      : !st.ahead
        ? `${st.target} já tem todos os commits`
        : st.conflicts?.length
          ? `Daria conflito em ${st.conflicts.join(', ')}`
          : undefined,
  };
  const remove: WorktreeButton = {
    label: 'Encerrar worktree',
    disabled: st.dirty ? 'Tem arquivo não commitado no worktree' : undefined,
  };
  const summary = !st.target
    ? 'Sala sem branch'
    : st.ahead
      ? `${commits(st.ahead)} a mais que ${st.target}${st.behind ? `, ${commits(st.behind)} atrás` : ''}`
      : `Tudo já está em ${st.target}`;
  const warnings = [
    st.dirty ? `${st.dirty} arquivo(s) não commitado(s) ficam de fora do merge e do PR.` : '',
    st.conflicts?.length ? `Conflito com ${target} em: ${st.conflicts.join(', ')}. Peça ao agente para trazer ${target} para a branch dele e resolver.` : '',
  ].filter(Boolean);
  return { pr, merge, remove, summary, warnings };
}

/** Texto da opção de apagar a branch ao encerrar: só liga se o trabalho tem outra cópia. */
export function deleteBranchOption(st: WorktreeStatus): { allowed: boolean; hint: string } {
  if (canDeleteBranch(st)) return { allowed: true, hint: st.ahead === 0 && st.target ? `O trabalho já está em ${st.target}.` : 'A branch está no origin.' };
  return { allowed: false, hint: `Ela tem commits que não estão em ${st.target ?? 'a sala'} nem no origin.` };
}

/** Como o indicador da memória (ai-memory) aparece no topo e o que o diálogo oferece. */
/** O estado do Obsidian que fica: o mais novo (a resposta de um pedido pode chegar depois do WebSocket). */
export function newerObsidian(cur: ObsidianStatus | undefined, next: ObsidianStatus): ObsidianStatus {
  return !cur || next.rev >= cur.rev ? next : cur;
}

/** Botão do Obsidian no topo e a linha de estado do diálogo. */
export function obsidianView(st: ObsidianStatus | undefined, now = Date.now()): { label: string; tone: 'on' | 'off' | 'warn' | 'busy'; state: string } {
  if (!st || !st.enabled) return { label: 'Obsidian', tone: 'off', state: st?.vault ? 'Desligado.' : 'Escolha a pasta do vault e ligue a sincronização.' };
  if (st.syncing) return { label: 'Obsidian…', tone: 'busy', state: 'Sincronizando…' };
  const ago = st.lastSync ? relativeAgo(now - st.lastSync) : undefined;
  const counts = st.mirrored !== undefined ? ` ${st.mirrored} ${st.mirrored === 1 ? 'nota' : 'notas'} no espelho, ${st.notes ?? 0} ${st.notes === 1 ? 'nota sua' : 'notas suas'} no ai-memory.` : '';
  if (st.error) return { label: 'Obsidian', tone: 'warn', state: `${st.error}${ago ? ` (${ago})` : ''}.${counts}` };
  return { label: 'Obsidian', tone: 'on', state: ago ? `Sincronizado ${ago}.${counts}` : 'Ligado: a primeira sincronização começa já.' };
}

function relativeAgo(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'agora há pouco';
  if (min < 60) return `há ${min} min`;
  const h = Math.floor(min / 60);
  return h < 24 ? `há ${h} h` : `há ${Math.floor(h / 24)} d`;
}

export function memoryView(st: MemoryStatus | undefined): {
  label: string;
  tone: 'on' | 'off' | 'warn' | 'busy';
  /** O que falta, em português, para a memória funcionar. */
  problems: string[];
  canInstall: boolean;
  canUninstall: boolean;
  /** No Windows: mostrar os comandos para colar no PowerShell. */
  showSteps: boolean;
} {
  if (!st) return { label: 'Memória', tone: 'off', problems: [], canInstall: false, canUninstall: false, showSteps: false };
  const busy = !!st.job && !st.job.done;
  const on = st.running && st.hooks && st.mcp;
  const any = st.running || st.hooks || st.mcp;
  const problems = on
    ? []
    : [
        !st.running ? 'O servidor do ai-memory não está respondendo.' : '',
        !st.hooks ? 'As sessões do Claude não estão sendo guardadas (faltam os hooks).' : '',
        !st.mcp ? 'O Claude não consegue consultar a memória (falta o MCP).' : '',
      ].filter(Boolean);
  // Servidor de outra versão que a fixada: funciona, mas o Instalar atualiza (com backup).
  if (st.outdated) problems.push(`O servidor está na versão ${st.serverVersion ?? 'antiga'}; o escritório usa a ${st.version}. Atualizar faz um backup dos dados antes.`);
  const outdated = !!st.outdated && on;
  const label = busy
    ? st.job!.kind === 'instalar' ? 'Memória: instalando…' : 'Memória: removendo…'
    : outdated ? 'Memória: atualizar' : on ? 'Memória: ligada' : any ? 'Memória: incompleta' : 'Memória: desligada';
  return {
    label,
    tone: busy ? 'busy' : outdated ? 'warn' : on ? 'on' : any ? 'warn' : 'off',
    problems,
    canInstall: st.autoInstall && !busy && (!on || !!st.outdated),
    canUninstall: st.autoInstall && !busy && any,
    showSteps: !st.autoInstall && !on,
  };
}

// ---------- explorador de arquivos ----------

/** Caminho de `name` dentro da pasta `dir` (vazio = raiz), sempre com "/". */
export function childPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

/** Pasta que contém `p` (vazio = raiz). */
export function parentPath(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

/** Por que o nome não serve para um arquivo ou pasta; undefined se serve. */
export function fileNameError(name: string): string | undefined {
  const n = name.trim();
  if (!n) return 'Digite um nome.';
  if (/[\\/]/.test(n)) return 'O nome não pode ter "/" nem "\\".';
  if (n === '.' || n === '..') return 'Esse nome não pode.';
  if (n.toLowerCase() === '.git') return 'A pasta .git fica de fora do explorador.';
  if (/[<>:"|?*\x00-\x1f]/.test(n)) return 'O Windows não aceita < > : " | ? * no nome.';
  return undefined;
}

/**
 * Onde fica um arquivo aberto depois de renomear `from` para `to`: o próprio arquivo ou uma
 * pasta acima dele. Undefined se a renomeação não o afeta.
 */
export function renamedPath(open: string, from: string, to: string): string | undefined {
  if (open === from) return to;
  if (open.startsWith(`${from}/`)) return to + open.slice(from.length);
  return undefined;
}

/** O arquivo aberto foi apagado junto com `removed` (ele mesmo ou uma pasta acima). */
export function removedWith(open: string, removed: string): boolean {
  return open === removed || open.startsWith(`${removed}/`);
}

/**
 * Marcas do git na árvore: a letra de cada arquivo alterado, e "•" nas pastas que têm algo
 * alterado dentro, para você achar as mudanças sem abrir pasta por pasta.
 */
export function treeMarks(changes: FileChange[]): Map<string, string> {
  const marks = new Map<string, string>();
  for (const c of changes) {
    marks.set(c.path, c.status === '??' ? '?' : c.status[0]);
    for (let dir = parentPath(c.path); dir; dir = parentPath(dir)) {
      if (marks.has(dir)) break;
      marks.set(dir, '•');
    }
  }
  return marks;
}

/** O arquivo no editor em relação ao último commit: igual, diferente ou novo (fora do git). */
export type HeadState = 'equal' | 'differs' | 'new' | 'unknown';

export interface EditorButtons {
  save: boolean;
  /** Volta ao que está salvo no disco. */
  undoEdit: boolean;
  /** Mostra o arquivo lado a lado com o último commit. */
  changes: boolean;
  /** Volta o arquivo inteiro ao último commit. */
  restore: boolean;
}

/** Quais botões o editor mostra, pelo estado do arquivo aberto. */
export function editorButtons(s: { readOnly: boolean; dirty: boolean; head: HeadState; showingChanges: boolean }): EditorButtons {
  if (s.readOnly) return { save: false, undoEdit: false, changes: false, restore: false };
  return {
    save: true,
    undoEdit: s.dirty,
    // Na tela de alterações o botão continua, para voltar ao editor.
    changes: s.head === 'differs' || s.showingChanges,
    restore: s.head === 'differs',
  };
}

/**
 * Compara o texto do editor com o do último commit (ausente = arquivo novo; null = sem git).
 * O fim de linha não conta: no Windows o git grava \r\n, e o arquivo pode ter vindo com \n.
 */
export function headState(current: string, head: string | null | undefined): HeadState {
  if (head === null) return 'unknown';
  if (head === undefined) return 'new';
  const lf = (t: string) => t.replace(/\r\n/g, '\n');
  return current === head || lf(current) === lf(head) ? 'equal' : 'differs';
}

// ---------- busca no explorador ----------

/** Busca com menos letras que isso não roda sozinha enquanto você digita (só com Enter). */
export const SEARCH_MIN = 2;

/** Ocorrências agrupadas por arquivo, na ordem em que vieram. */
export function groupMatches<T extends { path: string }>(matches: T[]): { path: string; matches: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const m of matches) {
    const g = groups.get(m.path);
    if (g) g.push(m);
    else groups.set(m.path, [m]);
  }
  return [...groups].map(([path, matches]) => ({ path, matches }));
}

/** A linha em pedaços, com `hit` nas ocorrências do texto buscado (para destacar). */
export function matchParts(text: string, query: string, caseSensitive: boolean): { text: string; hit: boolean }[] {
  if (!query) return [{ text, hit: false }];
  const hay = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const parts: { text: string; hit: boolean }[] = [];
  let from = 0;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
    if (at > from) parts.push({ text: text.slice(from, at), hit: false });
    parts.push({ text: text.slice(at, at + needle.length), hit: true });
    from = at + needle.length;
  }
  if (from < text.length || !parts.length) parts.push({ text: text.slice(from), hit: false });
  return parts;
}

/** Resumo acima dos resultados. */
export function searchSummary(r: { matches: unknown[]; files: number; truncated: boolean }): string {
  if (!r.matches.length) return 'Nada encontrado.';
  const n = r.matches.length;
  const files = `${r.files} arquivo${r.files === 1 ? '' : 's'}`;
  if (r.truncated) return `Os primeiros ${n} resultados, em ${files}. Refine a busca para ver o resto.`;
  return `${n} resultado${n === 1 ? '' : 's'} em ${files}.`;
}

// ---------- painel de git ----------

/** Seções do painel de git que você pode recolher. */
export type GitSection = 'worktree' | 'working' | 'branch' | 'commits';

/** Como cada seção começa: as de arquivos abertas, os últimos commits fechados. */
const GIT_SECTIONS_OPEN: Record<GitSection, boolean> = { worktree: true, working: true, branch: true, commits: false };

/** A seção está aberta: o que você escolheu por último, ou o padrão dela. */
export function gitSectionOpen(saved: Partial<Record<GitSection, boolean>>, sec: GitSection): boolean {
  return saved[sec] ?? GIT_SECTIONS_OPEN[sec];
}

// ---------- projetos da sala ----------

/** Projeto que os painéis da sala mostram: o escolhido, se ainda é da sala; senão o primeiro. */
export function roomProject(room: Room | undefined, selected?: string): Project | undefined {
  const all = room?.projects ?? [];
  return all.find((p) => p.id === selected) ?? all[0];
}

/** Projeto de um agente (registros antigos, sem projeto, ficam no primeiro da sala). */
export function agentProject(room: Room | undefined, agent: Agent | undefined): Project | undefined {
  return agent && roomProject(room, agent.projectId);
}

/**
 * Pasta do git e do explorador quando nenhum agente está selecionado: a do projeto escolhido.
 * Uma sala de um projeto só, na própria pasta, continua usando a rota da sala.
 */
export function roomFolder(room: Room, selected?: string): { base: string; label: string } {
  const p = roomProject(room, selected);
  if (!p || (room.projects!.length === 1 && p.path === room.path)) return { base: `/api/rooms/${room.id}`, label: `${room.name} · ${room.path}` };
  return { base: `/api/projects/${p.id}`, label: `${room.name} · ${p.name} (${p.path})` };
}

/**
 * Pasta escolhida no seletor, para o campo "mais um projeto": relativa à raiz da sala quando fica
 * dentro dela (o servidor resolve a partir da raiz); fora dela, o caminho inteiro (o servidor recusa).
 */
export function pathInRoot(root: string, picked: string): string {
  const norm = (p: string) => p.replace(/[\\/]+$/, '');
  const r = norm(root);
  const p = norm(picked);
  if (p === r) return '.';
  for (const sep of ['/', '\\']) if (p.startsWith(r + sep)) return p.slice(r.length + 1);
  return picked;
}

// ---------- quem está fazendo o quê ----------

/** Como cada estado aparece no quadro da sala. */
export const STATUS_TEXT: Record<Agent['status'], string> = {
  waiting: 'Pedindo permissão',
  done: 'Terminou',
  working: 'Trabalhando',
  starting: 'Chegando',
  idle: 'Livre',
  exited: 'Fora',
};

/** Ordem no quadro: quem precisa de você primeiro, depois quem está trabalhando, e os parados por último. */
const BOARD_ORDER: Agent['status'][] = ['waiting', 'done', 'working', 'starting', 'idle', 'exited'];

export interface BoardRow {
  agent: Agent;
  status: string;
  /** O pedido em que está (o último que recebeu), para saber no que cada um trabalha. */
  task: string;
  /** O que está fazendo agora (vazio quando a atividade só repete o estado). */
  doing: string;
  /** Há quanto tempo, pela última atividade dele ("agora", "há 3 min"). */
  since: string;
}

export interface BoardGroup {
  /** Projeto (ausente numa sala de um projeto só). */
  project?: Project;
  rows: BoardRow[];
}

export function ago(ts: number | undefined, now: number): string {
  if (!ts) return '';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return 'agora';
  const m = Math.round(s / 60);
  if (m < 60) return `há ${m} min`;
  const h = Math.round(m / 60);
  return h < 24 ? `há ${h} h` : `há ${Math.round(h / 24)} d`;
}

/**
 * Quadro da sala: os agentes do Claude dela (sem terminais e sem quem está na sala de guerra só
 * por um incidente), agrupados por projeto quando a sala tem mais de um.
 */
export function squadBoard(room: Room, agents: Agent[], activity: ActivityEvent[], now: number): BoardGroup[] {
  const last = new Map<string, number>();
  const task = new Map<string, string>();
  for (const e of activity) {
    last.set(e.agentId, Math.max(last.get(e.agentId) ?? 0, e.ts));
    if (e.kind === 'prompt') task.set(e.agentId, e.text.replace(/^Pedido:\s*/, ''));
  }
  const people = agents.filter((a) => a.roomId === room.id && a.kind !== 'shell' && !a.forIncident);
  const row = (a: Agent): BoardRow => {
    const repeats = !a.activity || /^(Pronto para trabalhar|Fora do escritório|Saiu do escritório|Terminou!)$/.test(a.activity);
    const shell = shellBubble(a, now);
    return {
      agent: a,
      status: a.incidentId ? 'Na sala de guerra' : shell && a.status !== 'waiting' ? 'Esperando o shell' : STATUS_TEXT[a.status],
      task: task.get(a.id) ?? '',
      doing: shell && a.status !== 'waiting' ? shell.long.replace(/^Esperando o shell: /, '⏳ ') : repeats ? '' : a.activity,
      since: ago(last.get(a.id) ?? a.createdAt, now),
    };
  };
  const sorted = (list: Agent[]) =>
    [...list].sort((a, b) => BOARD_ORDER.indexOf(a.status) - BOARD_ORDER.indexOf(b.status) || a.createdAt - b.createdAt).map(row);
  const projects = room.projects ?? [];
  if (projects.length < 2) return people.length ? [{ rows: sorted(people) }] : [];
  return projects
    .map((p) => ({ project: p, rows: sorted(people.filter((a) => (agentProject(room, a)?.id ?? '') === p.id)) }))
    .filter((g) => g.rows.length);
}

// ---------- modelos por projeto ----------

/**
 * Agentes do projeto abertos com outros modelos que os escolhidos agora: a troca vale quando
 * eles retomam. Quem está fora do escritório já pega a escolha nova ao voltar.
 */
export function staleModelAgents(room: Room, project: Project, agents: Agent[]): Agent[] {
  const want = (agent: Agent) =>
    modelsLabel(modelsForAgent(project.models, agent.kind === 'codex' ? 'codex' : agent.kind === 'antigravity' ? 'antigravity' : 'claude'));
  return agents.filter(
    (a) => a.roomId === room.id && a.kind !== 'shell' && a.status !== 'exited' && agentProject(room, a)?.id === project.id && (a.models ?? 'padrão da conta') !== want(a),
  );
}

// ---------- consumo ----------

export type UsagePeriod = 'hoje' | '7d' | '30d';

/** Começo e fim do período do painel: hoje é desde a meia-noite; 7 e 30 dias contam o dia de hoje. */
export function periodRange(period: UsagePeriod, now: number): { from: number; to: number } {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const days = period === 'hoje' ? 0 : period === '7d' ? 6 : 29;
  midnight.setDate(midnight.getDate() - days);
  return { from: midnight.getTime(), to: now + 1 };
}

/** Os dias do período, em ordem (data local "AAAA-MM-DD"): o gráfico mostra também os dias sem uso. */
export function periodDays(period: UsagePeriod, now: number): string[] {
  const { from } = periodRange(period, now);
  const out: string[] = [];
  const d = new Date(from);
  while (d.getTime() <= now) {
    out.push(dayKey(d.getTime()));
    d.setDate(d.getDate() + 1);
  }
  return out;
}

/** Topo do eixo: o próximo número "redondo" (1, 2 ou 5 vezes uma potência de 10). */
export function niceMax(v: number): number {
  if (v <= 0) return 0;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 5, 10].map((m) => m * p).find((m) => m >= v)!;
}

/**
 * Cor de cada fonte: as quatro primeiras na ordem fixa (validada no fundo escuro do escritório);
 * da quinta em diante, todas em cinza ("outras").
 */
export const SOURCE_COLORS = ['#3987e5', '#d95926', '#199e70', '#c98500'];
export function sourceColor(sources: string[], source: string): string {
  const i = sources.indexOf(source);
  return i >= 0 && i < SOURCE_COLORS.length ? SOURCE_COLORS[i] : '#737aa2';
}

/** Consumo de um projeto na janela aberta do plano: tokens e a parte dele na janela. */
export function projectWindowUsage(summary: UsageSummary | undefined, projectId: string): { tokens: number; share: number; end: number } | undefined {
  const w = summary?.window;
  if (!w) return undefined;
  const row = w.places.find((p) => p.place.projectId === projectId);
  const tokens = row ? totalTokens(row.tokens) : 0;
  return { tokens, share: w.total ? tokens / w.total : 0, end: w.end };
}

/**
 * As salas e os projetos do escritório sempre aparecem; das pastas de fora dele, só as maiores, e o
 * resto vira uma linha só ("outras N pastas"), para a tabela não ficar enorme.
 */
export function topPlaces(rows: UsageRow[], keep: number): UsageRow[] {
  const inside = rows.filter((r) => r.place.roomId);
  const outside = rows.filter((r) => !r.place.roomId);
  const shown = outside.slice(0, Math.max(0, keep - inside.length));
  const rest = outside.slice(shown.length);
  const out = [...inside, ...shown].sort((a, b) => totalTokens(b.tokens) - totalTokens(a.tokens));
  if (rest.length) {
    const sum = { place: { key: 'outras', label: `Outras ${rest.length} pastas fora do escritório` }, tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }, cost: 0, bySource: {} as Record<string, number> };
    for (const r of rest) {
      sum.tokens.input += r.tokens.input;
      sum.tokens.output += r.tokens.output;
      sum.tokens.cacheWrite += r.tokens.cacheWrite;
      sum.tokens.cacheRead += r.tokens.cacheRead;
      sum.cost += r.cost;
    }
    out.push(sum);
  }
  return out;
}

// ---------- uso oficial do plano ----------

export interface PlanLimitView {
  pct: number;
  /** "18:54" (hoje) ou "sex 14:00" (outro dia). */
  resets: string;
  /** 80% ou mais: perto do limite. */
  high: boolean;
}

/** O plano como o painel mostra: porcentagens inteiras, a hora de reiniciar e se o número está velho. */
export function planView(
  plan: PlanUsage | undefined,
  now: number,
): { fiveHour?: PlanLimitView; sevenDay?: PlanLimitView; extra?: (PlanLimitView & { name: string })[]; stale: boolean } | undefined {
  if (!plan || (!plan.fiveHour && !plan.sevenDay && !plan.extra?.length)) return undefined;
  const when = (ts: number) => {
    const d = new Date(ts);
    const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date(now).toDateString() ? hm : `${d.toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '')} ${hm}`;
  };
  const view = (w: PlanUsage['fiveHour']) => w && { pct: Math.round(w.usedPct), resets: when(w.resetsAt), high: w.usedPct >= 80 };
  const extra = plan.extra?.map((w) => ({ name: w.name, ...view(w)! }));
  return { fiveHour: view(plan.fiveHour), sevenDay: view(plan.sevenDay), ...(extra?.length ? { extra } : {}), stale: now - plan.updatedAt > PLAN_STALE_MS };
}

// ---------- pedidos respondidos pelo escritório ----------

/** O pedido mais antigo do agente (é o que o terminal está mostrando). */
export function requestFor(agentId: string | undefined, requests: PendingRequest[]): PendingRequest | undefined {
  return agentId ? requests.filter((r) => r.agentId === agentId).sort((a, b) => a.createdAt - b.createdAt)[0] : undefined;
}

/**
 * Respostas das perguntas no formato do Claude Code: texto da pergunta → opção escolhida (várias
 * juntas por vírgula), ou o que você escreveu em "Outra". Pergunta sem resposta não entra.
 */
export function questionAnswers(questions: Question[], chosen: Record<string, string[]>, other: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const q of questions) {
    const free = other[q.question]?.trim();
    const picks = (chosen[q.question] ?? []).filter(Boolean);
    const value = free ? (q.multiSelect && picks.length ? [...picks, free].join(', ') : free) : picks.join(', ');
    if (value) out[q.question] = value;
  }
  return out;
}

// ---------- sala viva ----------

/**
 * Luz da sala: apagada quando ninguém da sala está ativo (todos fora do escritório ou sala vazia);
 * de noite (19h às 6h) as acesas ficam com luz quente; de dia, normal.
 */
export function roomLight(agents: Agent[], hour: number): 'apagada' | 'noite' | 'dia' {
  if (!agents.some((a) => a.status !== 'exited')) return 'apagada';
  return hour >= 19 || hour < 6 ? 'noite' : 'dia';
}

/** Balão de quem terminou a vez mas deixou um comando rodando: a fase da espera e há quanto tempo. */
export function shellBubble(a: Agent, now: number): { short: string; long: string } | undefined {
  const s = a.shells?.at(-1);
  if (!s || a.status === 'exited') return undefined;
  const st = shellStage(now - s.since);
  const more = (a.shells?.length ?? 0) > 1 ? ` (+${a.shells!.length - 1})` : '';
  return { short: `${st.icon} ${elapsed(now - s.since)}`, long: `Esperando o shell: ${s.command}${more} · ${elapsed(now - s.since)} · ${st.label}` };
}

// ---------- multi-telas ----------

/** Uma tela da grade: o terminal de um agente ou terminal de uma sala. */
export interface GridSlot {
  agentId: string;
  /** Sala do agente: trocar entre os agentes e terminais da sala troca o da tela dela. */
  room: string;
  pinned: boolean;
  /** Última vez que você abriu, clicou ou digitou nela: a mais antiga sem pin é a que sai. */
  usedAt: number;
}

export const GRID_MAX = 4;

/**
 * Abre o terminal de um agente na grade (até 4 telas). Já aberto: só marca o uso. Sala já
 * aberta numa tela sem pin: troca o agente dela, no mesmo lugar (uma tela por sala, com
 * quantos agentes e terminais ela tiver). Senão ocupa uma tela nova ou,
 * com as 4 ocupadas, a sem pin usada há mais tempo. Todas com pin: `full`, nada muda.
 */
export function gridOpen(slots: GridSlot[], agentId: string, room: string, now: number): { slots: GridSlot[]; replaced?: string; full?: boolean } {
  if (slots.some((s) => s.agentId === agentId)) return { slots: gridTouch(slots, agentId, now) };
  const fresh: GridSlot = { agentId, room, pinned: false, usedAt: now };
  const same = slots.findIndex((s) => s.room === room && !s.pinned);
  if (same >= 0) return { slots: slots.map((s, i) => (i === same ? fresh : s)), replaced: slots[same].agentId };
  if (slots.length < GRID_MAX) return { slots: [...slots, fresh] };
  const free = slots.filter((s) => !s.pinned);
  if (!free.length) return { slots, full: true };
  const oldest = free.reduce((a, b) => (b.usedAt < a.usedAt ? b : a));
  return { slots: slots.map((s) => (s === oldest ? fresh : s)), replaced: oldest.agentId };
}

export function gridTouch(slots: GridSlot[], agentId: string, now: number): GridSlot[] {
  return slots.map((s) => (s.agentId === agentId ? { ...s, usedAt: now } : s));
}

export function gridTogglePin(slots: GridSlot[], agentId: string): GridSlot[] {
  return slots.map((s) => (s.agentId === agentId ? { ...s, pinned: !s.pinned } : s));
}

export function gridClose(slots: GridSlot[], agentId: string): GridSlot[] {
  return slots.filter((s) => s.agentId !== agentId);
}

/** Tira da grade quem saiu do escritório de vez (agente removido). */
export function gridPrune(slots: GridSlot[], agents: Pick<Agent, 'id'>[]): GridSlot[] {
  const ids = new Set(agents.map((a) => a.id));
  const kept = slots.filter((s) => ids.has(s.agentId));
  return kept.length === slots.length ? slots : kept;
}

/** Grade guardada no navegador: só o que tem a forma certa, no máximo 4. A antiga guardava `sala:projeto`. */
export function gridParse(raw: string | null): GridSlot[] {
  try {
    const list = JSON.parse(raw ?? '[]');
    if (!Array.isArray(list)) return [];
    return list
      .map((s) => ({ s, room: s && typeof s.room === 'string' ? s.room : s && typeof s.project === 'string' ? s.project.split(':')[0] : undefined }))
      .filter(({ s, room }) => room && typeof s.agentId === 'string')
      .map(({ s, room }) => ({ agentId: s.agentId, room: room as string, pinned: !!s.pinned, usedAt: Number(s.usedAt) || 0 }))
      .slice(0, GRID_MAX);
  } catch {
    return [];
  }
}

// ---------- consumo: sessão de cada IA ----------

export interface ProviderCard {
  source: ProviderSession['source'];
  label: string;
  /** "Sessão aberta 14:05–19:05" ou "Sem sessão aberta". */
  session: string;
  limits: { name: string; pct: number; resets: string; high: boolean }[];
  tokens?: string;
  cost?: string;
  /** Resumo dos modelos usados na sessão aberta (ex.: "claude-opus-5-6: 120 mil"). */
  models?: string;
  note: string;
}

/** O card de cada IA no consumo: os limites oficiais (se o CLI informa) e o gasto na janela de 5 h. */
export function providerCards(providers: ProviderSession[] | undefined, now: number): ProviderCard[] {
  const hm = (ts: number) => new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  return (providers ?? []).map((p) => {
    const view = planView(p.plan, now);
    const limits = [
      view?.fiveHour && { name: 'Sessão (5 h)', ...view.fiveHour },
      view?.sevenDay && { name: 'Semana', ...view.sevenDay },
      ...(view?.extra ?? []),
    ].filter((l): l is { name: string; pct: number; resets: string; high: boolean } => !!l);
    const w = p.window;
    const session = w ? `Sessão aberta ${hm(w.start)}–${hm(w.end)}${w.official ? '' : ' (estimada)'}` : 'Sem sessão aberta';
    const stale = view?.stale ? ' Números de mais de 30 min: podem ter mudado fora do escritório.' : '';
    const note = limits.length
      ? `Número oficial do ${p.source === 'antigravity' ? 'Antigravity' : PROVIDER_LABEL[p.source]}${p.plan?.planType ? ` (plano ${p.plan.planType})` : ''}.${stale}`
      : p.source === 'claude'
        ? 'Estimativa: o número oficial chega quando uma sessão do escritório responder (planos Pro, Max e Ultra).'
        : p.source === 'antigravity'
          ? 'Estimativa: o limite oficial chega quando um agente Antigravity aberto pelo escritório atualizar a statusline.'
          : 'Estimativa: o limite oficial chega na próxima resposta do Codex.';
    const modelList = w?.byModel
      ? Object.entries(w.byModel)
          .sort(([, a], [, b]) => b - a)
          .slice(0, 3)
          .map(([m, n]) => `${m}: ${formatTokens(n)}`)
          .join(' · ')
      : '';
    return {
      source: p.source,
      label: PROVIDER_LABEL[p.source],
      session,
      limits,
      ...(w ? { tokens: `${formatTokens(totalTokens(w.tokens))} tokens · ${w.responses} ${w.responses === 1 ? 'resposta' : 'respostas'}`, cost: formatUsd(w.cost) } : {}),
      ...(modelList ? { models: modelList } : {}),
      note,
    };
  });
}

// ---------- leitura de markdown no explorador ----------

/** Arquivos que abrem na leitura (o markdown renderizado) em vez do editor. */
export function isMarkdown(file: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(file);
}

/** Âncora de um título, como no GitHub: minúsculas, sem pontuação, espaços viram hífen. */
export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

export type MdLink = { kind: 'external'; url: string } | { kind: 'anchor'; id: string } | { kind: 'file'; path: string; anchor?: string };

/**
 * Para onde vai um link do markdown aberto em `from`: um site (abre em outra aba), um título do
 * próprio arquivo, ou outro arquivo do projeto (abre no explorador). Fora do projeto ou de um
 * esquema estranho (javascript:, file:): undefined, e o clique não faz nada.
 */
export function mdLinkTarget(from: string, href: string): MdLink | undefined {
  const h = href.trim();
  if (!h) return undefined;
  if (/^(https?:|mailto:)/i.test(h)) return { kind: 'external', url: h };
  if (/^[a-z][a-z0-9+.-]*:/i.test(h) || h.startsWith('//')) return undefined;
  if (h.startsWith('#')) return { kind: 'anchor', id: decodeURIComponent(h.slice(1)) };
  const [rawPath, anchor] = h.split('#', 2);
  let rel: string;
  try {
    rel = decodeURIComponent(rawPath.split('?')[0]);
  } catch {
    return undefined;
  }
  const parts = rel.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return undefined;
      parts.pop();
    } else parts.push(seg);
  }
  if (!parts.length) return undefined;
  return { kind: 'file', path: parts.join('/'), ...(anchor ? { anchor: decodeURIComponent(anchor) } : {}) };
}
