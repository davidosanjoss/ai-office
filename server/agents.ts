import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pty, { type IPty } from '@lydell/node-pty';
import type { Agent, Floor, Room } from '../shared/types.ts';
import { findTranscript } from './discover.ts';
import { addWorktree } from './git.ts';
import { modelLaunch, modelsForAgent, modelsLabel } from '../shared/models.ts';
import { agySessionSettings, agyUserStatusLine, antigravityArgs, ensureAgyPlugin, setAgyPrompt } from './antigravity.ts';
import { feedAgy, forgetAgy, resizeAgy, watchAgy } from './agy-prompt.ts';
import { codexArgs, setCodexPrompt } from './codex.ts';
import { agyHasMemory, claudeHasMemory, claudeWiring, codexMemory, memoryBridge } from './memory.ts';
import { nowText, projectOf, roomContext } from './projects.ts';
import { agentMovedOn } from './permissions.ts';
import { forgetShells } from './live.ts';
import { CLAUDE_DIR, CODEX_DIR, DATA_DIR, HOST, PORT, officeMcpServer, antigravityBin, claudeBin, codexBin, defaultShell, isWindows, ptyCommand } from './platform.ts';
import { store } from './store.ts';
import { buildDossier, clearFirstPrompt, contextInfo, setFirstPrompt, setPendingDossier } from './context.ts';
import { DEFAULT_REVIEW_POLICY, MASTER_MAX_CHILDREN, type ReviewPolicy, masterInitialPrompt, masterInstructions } from '../shared/orchestration.ts';
import { type ProfessionId, professionFromName } from '../shared/professions.ts';
import { recordSessionProfession } from './profession-usage.ts';

const HOOK_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'office-hook.mjs');
const PERMISSION_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'office-permission.mjs');
const STATUSLINE_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'office-statusline.mjs');
/** Um pouco mais que a espera do office-permission.mjs (30 min), para ele sair sozinho. */
export const PERMISSION_TIMEOUT_S = 1860;
export const SETTINGS_FILE = path.join(DATA_DIR, 'claude-hooks.json');
const SCROLLBACK_LIMIT = 400_000;
/** Saiu com erro em menos tempo que isso: falhou ao iniciar, e a mensagem vai para a atividade. */
const QUICK_EXIT_MS = 10_000;

const HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Notification',
  'Stop',
  'SubagentStop',
  'SessionEnd',
];

const NAMES = [
  'Ana', 'Bruno', 'Carla', 'Diego', 'Elisa', 'Fábio', 'Gabi', 'Heitor', 'Iara', 'João',
  'Kátia', 'Leo', 'Marina', 'Nina', 'Otávio', 'Paula', 'Rafa', 'Sofia', 'Tiago', 'Vitória',
];

const running = new Map<string, IPty>();
// Fica guardado mesmo depois que o processo termina, para você ver o que ele mostrou ao sair.
const scrollbacks = new Map<string, string>();

/** Ferramentas do ai-memory liberadas nas sessões do escritório (leitura e atualização de docs/todos/contexto). */
const MEMORY_MCP_TOOLS = [
  'memory_query',
  'memory_read_page',
  'memory_briefing',
  'memory_explore',
  'memory_recent',
  'memory_status',
  'memory_read_session_observations',
  'memory_message_list',
  'memory_message_send',
  'memory_message_pop',
  'memory_handoff_list',
  'memory_write_page',
  'memory_patch_page',
  'memory_feedback',
];

/** Settings passado com --settings: só as sessões do escritório recebem esses hooks. */
function hookSettings(opts: { master?: boolean } = {}) {
  const command = `"${process.execPath}" "${HOOK_SCRIPT}"`;
  const hooks: Record<string, unknown> = {};
  for (const event of HOOK_EVENTS) {
    // Stop e SessionStart esperam a decisão do escritório (política de contexto grande).
    const timeout = event === 'Stop' || event === 'SessionStart' ? 10 : 5;
    hooks[event] = [{ matcher: '', hooks: [{ type: 'command', command: `${command} ${event}`, timeout }] }];
  }
  // A statusline é por onde o Claude Code entrega o uso oficial do plano (rate_limits). A sua, se
  // houver, continua aparecendo: o script a roda com o mesmo JSON (AI_OFFICE_STATUSLINE).
  const statusLine = { type: 'command', command: `"${process.execPath}" "${STATUSLINE_SCRIPT}"` };
  // Pedidos de permissão e perguntas também aparecem no escritório (o hook espera a sua resposta lá).
  hooks.PermissionRequest = [{ matcher: '', hooks: [{ type: 'command', command: `"${process.execPath}" "${PERMISSION_SCRIPT}"`, timeout: PERMISSION_TIMEOUT_S }] }];
  const allow = [
    'mcp__ai-office__aguardar',
    'mcp__ai-office__cotas',
    // No Agente Mestre (Odin), após a aprovação humana do Gate 1, delegar/enviar/verificar/encerrar
    // rodam sem interromper; `integrar_worker` (merge/PR) fica fora para sempre exigir aprovação.
    ...(opts.master
      ? [
          'mcp__ai-office__delegar',
          'mcp__ai-office__enviar',
          'mcp__ai-office__verificar_escopo',
          'mcp__ai-office__encerrar_worker',
          'mcp__ai-office__transferir_worker',
        ]
      : []),
    ...MEMORY_MCP_TOOLS.flatMap((t) => [`mcp__ai-memory__${t}`, `mcp__ai-office-memory__${t}`]),
  ];
  return { hooks, statusLine, permissions: { allow } };
}
fs.writeFileSync(SETTINGS_FILE, JSON.stringify(hookSettings(), null, 2));

/**
 * Arquivos da sessão com os padrões do andar. Co-autoria desligada: um settings próprio do
 * andar, com os mesmos hooks e a atribuição vazia. Instruções: um arquivo para
 * --append-system-prompt-file (no Windows, texto com quebras de linha não passa inteiro pelo cmd.exe).
 */
export function floorSessionFiles(floor: Floor | undefined, master = false): { settings: string; prompt?: string } {
  const d = floor?.defaults;
  let settings = SETTINGS_FILE;
  let prompt: string | undefined;
  const noCoAuthor = !!floor && d?.coAuthor === false;
  if (noCoAuthor || master) {
    const suffix = `${noCoAuthor ? `-${floor!.id}` : ''}${master ? '-master' : ''}`;
    settings = path.join(DATA_DIR, `claude-hooks${suffix}.json`);
    const base = hookSettings({ master });
    fs.writeFileSync(settings, JSON.stringify(noCoAuthor ? { ...base, attribution: { commit: '', pr: '' } } : base, null, 2));
  }
  if (floor && d?.instructions) {
    prompt = path.join(DATA_DIR, `andar-${floor.id}.md`);
    fs.writeFileSync(prompt, d.instructions);
  }
  return { settings, prompt };
}

// O quadro de cada sala acompanha os agentes: regravado logo depois de cada mudança (agrupando as seguidas).
const nowTimers = new Map<string, NodeJS.Timeout>();
store.on('msg', (msg: { t: string; agent?: Agent }) => {
  const roomId = msg.t === 'agent' ? msg.agent?.roomId : undefined;
  if (!roomId || nowTimers.has(roomId)) return;
  nowTimers.set(
    roomId,
    setTimeout(() => {
      nowTimers.delete(roomId);
      const room = store.rooms.get(roomId);
      if (room && fs.existsSync(roomDir(roomId))) writeNowFile(room);
    }, 500),
  );
});

const roomDir = (roomId: string) => path.join(DATA_DIR, 'salas', roomId);
/** Quadro vivo de quem está fazendo o quê na sala, que os agentes dela leem. */
export const nowFile = (roomId: string) => path.join(roomDir(roomId), 'agora.md');

/** Regrava o quadro da sala (chamado a cada mudança de um agente dela). */
export function writeNowFile(room: Room) {
  fs.mkdirSync(roomDir(room.id), { recursive: true });
  fs.writeFileSync(nowFile(room.id), nowText(room, [...store.agents.values()]));
}

/**
 * Prompt de sistema acrescentado a um agente: as instruções do andar e o contexto da sala (o
 * sistema, os projetos vizinhos, os documentos da raiz e a memória compartilhada).
 */
export function agentPromptFile(agent: Agent, room: Room, floor: Floor | undefined): string {
  const memory = agent.kind === 'codex' ? !!codexMemory() : agent.kind === 'antigravity' ? agyHasMemory() : claudeHasMemory();
  const project = projectOf(room, agent.projectId);
  const master =
    agent.role === 'master'
      ? masterInstructions({
          projectName: project.name,
          reviewPolicy: project.orchestration?.reviewPolicy ?? DEFAULT_REVIEW_POLICY,
          maxWorkers: project.orchestration?.maxWorkers ?? MASTER_MAX_CHILDREN,
          marketingEnabled: project.orchestration?.marketingEnabled,
        })
      : undefined;
  const parts = [master, floor?.defaults?.instructions?.trim(), roomContext(room, agent, { memory, nowFile: nowFile(room.id) })];
  const file = path.join(roomDir(room.id), `prompt-${agent.id}.md`);
  fs.mkdirSync(roomDir(room.id), { recursive: true });
  fs.writeFileSync(file, parts.filter(Boolean).join('\n\n---\n\n'));
  writeNowFile(room);
  return file;
}

function pickName(roomId: string): string {
  const used = new Set([...store.agents.values()].filter((a) => a.roomId === roomId).map((a) => a.name));
  const free = NAMES.filter((n) => !used.has(n));
  const pool = free.length ? free : NAMES;
  const name = pool[Math.floor(Math.random() * pool.length)];
  return free.length ? name : `${name} ${used.size + 1}`;
}

/** Nome seguro para pasta e branch: "Vitória Souza" → "vitoria-souza". */
export function slugify(name: string): string {
  return (
    name
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^\w-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'agente'
  );
}

export function getScrollback(id: string): string {
  return scrollbacks.get(id) ?? '';
}

export function isRunning(id: string): boolean {
  return running.has(id);
}

function shellName(roomId: string, incidentId?: string): string {
  // Os terminais da sala de guerra contam à parte dos da sala do projeto onde abrem.
  const used = new Set(
    [...store.agents.values()]
      .filter((a) => a.kind === 'shell' && (incidentId ? a.incidentId === incidentId : a.roomId === roomId && !a.incidentId))
      .map((a) => a.name),
  );
  let n = 1;
  while (used.has(`Terminal ${n}`)) n++;
  return `Terminal ${n}`;
}

/**
 * Abre uma aba de terminal comum (o seu shell) na pasta da sala, sem Claude. Com `incidentId`,
 * o terminal é da sala de guerra: aparece nas abas dela e fecha quando o incidente é encerrado.
 */
export function createShell(roomId: string, opts: { incidentId?: string; projectId?: string } = {}): Agent {
  const room = store.rooms.get(roomId);
  if (!room) throw new Error('Sala não encontrada');
  // Sem projeto escolhido, o terminal abre na raiz da sala.
  const project = opts.projectId ? room.projects?.find((p) => p.id === opts.projectId) : undefined;
  const agent: Agent = {
    id: randomUUID().slice(0, 8),
    kind: 'shell',
    roomId,
    name: shellName(roomId, opts.incidentId),
    ...(project ? { projectId: project.id } : {}),
    cwd: project?.path ?? room.path,
    sessionId: '',
    status: 'idle',
    activity: path.basename(defaultShell()),
    subagents: 0,
    createdAt: Date.now(),
    ...(opts.incidentId ? { incidentId: opts.incidentId, forIncident: true } : {}),
  };
  store.putAgent(agent);
  spawn(agent, false);
  return agent;
}

export async function createAgent(
  roomId: string,
  opts: {
    name?: string;
    worktree?: boolean;
    incidentId?: string;
    projectId?: string;
    kind?: 'claude' | 'codex' | 'antigravity';
    profession?: ProfessionId;
    role?: 'master' | 'worker';
    reviewPolicy?: ReviewPolicy;
    maxWorkers?: number;
    marketingEnabled?: boolean;
    /** Quando `role === 'master'`, inicia automaticamente com `/grill-with-docs` (padrão: true). */
    startWithGrill?: boolean;
    /** Reaproveita um worktree/pasta existente (usado no handoff cross-provider). */
    reuseWorktree?: { cwd: string; branch?: string; pr?: string };
    /** Ajusta o agente antes de o processo abrir (a delegação prepara a tarefa do SessionStart). */
    setup?: (agent: Agent) => void;
  },
): Promise<Agent> {
  const room = store.rooms.get(roomId);
  if (!room) throw new Error('Sala não encontrada');
  if (opts.projectId && !room.projects?.some((p) => p.id === opts.projectId)) throw new Error('Projeto não encontrado na sala');
  const project = projectOf(room, opts.projectId);
  if (opts.kind === 'codex' && !codexBin()) throw new Error('Codex CLI não encontrado no PATH');
  if (opts.kind === 'antigravity' && !antigravityBin()) throw new Error('Antigravity CLI (agy) não encontrado no PATH');
  const isMaster = opts.role === 'master';
  const name = opts.name?.trim() || (isMaster ? 'Odin' : pickName(roomId));
  const id = randomUUID().slice(0, 8);

  let cwd = opts.reuseWorktree?.cwd ?? project.path;
  let worktreeBranch: string | undefined = opts.reuseWorktree?.branch;
  const worktreePr: string | undefined = opts.reuseWorktree?.pr;
  if (opts.worktree && !isMaster && !opts.reuseWorktree) {
    const slug = slugify(name);
    worktreeBranch = `office/${slug}-${id}`;
    cwd = path.join(DATA_DIR, 'worktrees', path.basename(project.path), `${slug}-${id}`);
    await addWorktree(project.path, cwd, worktreeBranch);
  }

  const agent: Agent = {
    id,
    kind: opts.kind ?? 'claude',
    roomId,
    projectId: project.id,
    name,
    cwd,
    worktreeBranch,
    ...(worktreePr ? { worktreePr } : {}),
    sessionId: opts.kind === 'codex' || opts.kind === 'antigravity' ? '' : randomUUID(),
    status: 'starting',
    activity: opts.incidentId ? 'Indo para a sala de guerra…' : isMaster ? 'Assumindo o comando do projeto…' : 'Chegando no escritório…',
    subagents: 0,
    createdAt: Date.now(),
    // Contratado para um incidente: vai direto para a sala de guerra e sai quando ela fecha.
    ...(opts.incidentId ? { incidentId: opts.incidentId, forIncident: true } : {}),
    ...(opts.profession || isMaster ? { profession: opts.profession ?? 'master' } : {}),
    ...(opts.role ? { role: opts.role } : {}),
  };
  opts.setup?.(agent);
  const prof = agent.profession ?? professionFromName(agent.name);
  if (prof) {
    agent.profession = prof;
    recordSessionProfession(agent.sessionId, prof);
  }
  if (isMaster) {
    // Ativa o Modo Orquestrado no projeto e registra este agente como Mestre (Odin).
    const nextOrch = {
      enabled: true,
      masterAgentId: agent.id,
      reviewPolicy: opts.reviewPolicy ?? project.orchestration?.reviewPolicy ?? DEFAULT_REVIEW_POLICY,
      ...(opts.maxWorkers ?? project.orchestration?.maxWorkers ? { maxWorkers: opts.maxWorkers ?? project.orchestration?.maxWorkers } : {}),
      ...(opts.marketingEnabled ?? project.orchestration?.marketingEnabled ? { marketingEnabled: true } : {}),
    };
    const updatedProjects = (room.projects ?? [project]).map((p) => (p.id === project.id ? { ...p, orchestration: nextOrch } : p));
    store.putRoom({ ...room, projects: updatedProjects });
    if (opts.startWithGrill !== false) {
      const kind = agent.kind === 'codex' || agent.kind === 'antigravity' ? agent.kind : 'claude';
      setFirstPrompt(agent.id, masterInitialPrompt(kind, project.name));
    }
  }
  store.putAgent(agent);
  spawn(agent, false);
  store.log(id, opts.incidentId ? `${name} foi chamado para a sala de guerra` : isMaster ? `${name} assumiu como Mestre (Asgard) de ${project.name}` : `${name} entrou na sala`, 'system');
  return agent;
}

/**
 * Retoma um agente cujo processo terminou, continuando a mesma conversa.
 * Se a conversa nunca chegou a ser salva, começa uma nova com o mesmo ID. Com `mode` ausente,
 * vale a política de contexto grande do andar: no automático, conversa grande com o cache frio
 * volta em sessão nova com resumo.
 */
export async function resumeAgent(id: string, mode?: 'retomar' | 'nova') {
  const agent = store.agents.get(id);
  if (!agent || running.has(id)) return;
  if (agent.kind !== 'shell' && (mode ?? (contextInfo(agent).choice === 'nova' ? 'nova' : 'retomar')) === 'nova') return freshAgent(id);
  appendScrollback(id, '\r\n\x1b[2m──── reaberto ────\x1b[0m\r\n');
  if (agent.kind === 'shell') {
    store.patchAgent(id, { status: 'idle', exitCode: undefined });
    spawn(agent, false);
    return;
  }
  const resume = agent.kind === 'codex' || agent.kind === 'antigravity' ? !!agent.sessionId : !!findTranscript(agent.sessionId);
  if (resume) clearFirstPrompt(id);
  store.patchAgent(id, {
    status: 'starting',
    activity: resume ? 'Voltando ao trabalho…' : 'Começando uma conversa nova…',
    subagents: 0,
    exitCode: undefined,
  });
  spawn(store.agents.get(id)!, resume);
  store.log(
    id,
    resume ? `${agent.name} voltou para a mesa` : `${agent.name} voltou, mas a conversa anterior não tinha sido salva: começando uma nova`,
    'system',
  );
}

/**
 * Sessão nova com resumo: em vez de reler uma conversa grande com o cache expirado, o agente
 * começa outra sessão, que recebe no SessionStart o dossiê montado pelo escritório (últimos
 * pedidos, tarefas, última resposta, git, o que ele gravou) e o caminho do transcript antigo.
 * Se o processo ainda está aberto, ele é encerrado antes.
 */
export async function freshAgent(id: string) {
  const agent = store.agents.get(id);
  if (!agent || agent.kind === 'shell') return;
  if (running.has(id)) await stopAgent(id);
  const current = store.agents.get(id);
  if (!current || running.has(id)) return;
  const text = await buildDossier(current);
  // No Claude o escritório escolhe o ID da sessão nova; no Codex e no Antigravity ele nasce na
  // sessão e chega no SessionStart.
  const sessionId = current.kind === 'codex' || current.kind === 'antigravity' ? '' : randomUUID();
  recordSessionProfession(sessionId, current.profession ?? professionFromName(current.name));
  appendScrollback(id, '\r\n\x1b[2m──── sessão nova com resumo ────\x1b[0m\r\n');
  store.patchAgent(id, {
    sessionId,
    pastSessions: [...(current.pastSessions ?? []), current.sessionId].slice(-20),
    contextSaved: false,
    status: 'starting',
    activity: 'Começando uma sessão nova com o resumo…',
    subagents: 0,
    exitCode: undefined,
  });
  setPendingDossier(id, sessionId, text);
  spawn(store.agents.get(id)!, false);
  store.log(id, `${current.name} voltou numa sessão nova, com o resumo da conversa anterior`, 'system');
}

/**
 * Argumentos do `claude`: sessão nova usa o ID que escolhemos; retomada continua a mesma conversa.
 * As instruções do andar valem por execução, então entram também ao retomar.
 */
export function claudeArgs(sessionId: string, resume: boolean, settingsFile = SETTINGS_FILE, promptFile?: string, addDirs: string[] = []): string[] {
  const args = ['--settings', settingsFile, resume ? '--resume' : '--session-id', sessionId];
  if (promptFile) args.push('--append-system-prompt-file', promptFile);
  // A raiz da sala: o agente lê os projetos vizinhos e os documentos dela sem pedir permissão.
  for (const dir of addDirs) args.push('--add-dir', dir);
  return args;
}

function appendScrollback(id: string, data: string) {
  let buf = (scrollbacks.get(id) ?? '') + data;
  if (buf.length > SCROLLBACK_LIMIT) buf = buf.slice(-SCROLLBACK_LIMIT);
  scrollbacks.set(id, buf);
}

/** Última linha com texto da saída, sem códigos de cor: costuma ser a mensagem de erro. */
export function lastLine(output: string): string {
  const plain = output
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?<>=]*[ -\/]*[@-~]/g, '')
    .replace(/\x1b[()][A-Z0-9]|\x1b[=>78]/g, '');
  const lines = plain.split(/\r?\n|\r/).map((l) => l.trim()).filter(Boolean);
  return lines.at(-1) ?? '';
}

function spawn(agent: Agent, resume: boolean) {
  const isShell = agent.kind === 'shell';
  const isCodex = agent.kind === 'codex';
  const isAgy = agent.kind === 'antigravity';
  const bin = isShell ? defaultShell() : isCodex ? codexBin() : isAgy ? antigravityBin() : claudeBin();
  if (!bin) {
    store.patchAgent(agent.id, {
      status: 'exited',
      activity: isCodex ? 'Codex CLI não encontrado no PATH' : isAgy ? 'Antigravity CLI (agy) não encontrado no PATH' : 'Claude Code não encontrado no PATH',
    });
    return;
  }
  let args: string[] = [];
  let modelEnv: Record<string, string> = {};
  const room = store.rooms.get(agent.roomId)!;
  if (isCodex) {
    const project = projectOf(room, agent.projectId);
    const floor = store.floors.get(room.floorId ?? '');
    const models = modelsForAgent(project.models, 'codex');
    const promptFile = agentPromptFile(agent, room, floor);
    // As instruções da sala entram como texto no SessionStart (o developer_instructions só aponta o arquivo).
    setCodexPrompt(agent.id, promptFile);
    args = codexArgs(agent, resume, models?.mode === 'unico' ? models.model : undefined, promptFile);
    store.patchAgent(agent.id, { models: modelsLabel(models) });
    modelEnv = { CODEX_HOME: CODEX_DIR };
  } else if (isAgy) {
    ensureAgyPlugin();
    const project = projectOf(room, agent.projectId);
    const floor = store.floors.get(room.floorId ?? '');
    const models = modelsForAgent(project.models, 'antigravity');
    const dirs = project.path === room.path ? [] : [room.path];
    setAgyPrompt(agent.id, agentPromptFile(agent, room, floor));
    args = antigravityArgs(agent, resume, models?.mode === 'unico' ? models.model : undefined, dirs, agySessionSettings());
    const label = modelsLabel(models);
    if (agent.models !== label) store.patchAgent(agent.id, { models: label });
  } else if (!isShell) {
    const floor = store.floors.get(room.floorId ?? '');
    const files = floorSessionFiles(floor, agent.role === 'master');
    const project = projectOf(room, agent.projectId);
    // Os modelos do projeto valem por execução: quem abre ou retoma pega a escolha atual.
    const projectModels = modelsForAgent(project.models, 'claude');
    const models = modelLaunch(projectModels);
    modelEnv = models.env;
    // Só a raiz da sala entra como pasta extra. A de contexto (~/.ai-office/contexto) não: o Claude Code
    // pedia para confiar nela a cada sessão, e quem grava ali é o escritório, não o agente.
    const dirs = project.path === room.path ? [] : [room.path];
    args = [...claudeArgs(agent.sessionId, resume, files.settings, agentPromptFile(agent, room, floor), dirs), '--mcp-config', officeMcpFile(agent.id, agent.role), ...models.args];
    const label = modelsLabel(projectModels);
    if (agent.models !== label) store.patchAgent(agent.id, { models: label });
  }
  const cmd = ptyCommand(bin, args);
  const cwd = fs.existsSync(agent.cwd) ? agent.cwd : projectOf(room, agent.projectId).path;
  // Só as sessões de agente reportam eventos ao escritório.
  const officeEnv = isShell
    ? {}
    : {
        AI_OFFICE_URL: `http://${HOST}:${PORT}`,
        AI_OFFICE_AGENT_ID: agent.id,
        ...(agent.role ? { AI_OFFICE_AGENT_ROLE: agent.role } : {}),
        ...(isCodex ? {} : isAgy ? agyStatusLineEnv() : userStatusLine()),
      };

  const proc = pty.spawn(cmd.file, cmd.args, {
    name: 'xterm-256color',
    cols: 120,
    rows: 32,
    cwd,
    env: {
      ...cleanEnv(),
      ...officeEnv,
      ...modelEnv,
      COLORTERM: 'truecolor',
    } as Record<string, string>,
    useConpty: isWindows ? true : undefined,
  });

  running.set(agent.id, proc);
  if (isAgy) watchAgy(agent.id, 120, 32, (data) => proc.write(data));
  const startedAt = Date.now();
  let output = '';

  proc.onData((data) => {
    ready.add(proc);
    if (output.length < 20_000) output += data;
    appendScrollback(agent.id, data);
    store.output(agent.id, data);
    if (isAgy && running.get(agent.id) === proc) feedAgy(agent.id, data);
  });

  proc.onExit(({ exitCode }) => {
    if (running.get(agent.id) === proc) {
      running.delete(agent.id);
      if (isAgy) forgetAgy(agent.id);
    }
    agentMovedOn(agent.id);
    forgetShells(agent.id);
    if (!store.agents.has(agent.id)) return;
    // Como num emulador de terminal: `exit` fecha a aba.
    if (isShell) {
      scrollbacks.delete(agent.id);
      return store.removeAgent(agent.id);
    }
    const failed = exitCode !== 0 && Date.now() - startedAt < QUICK_EXIT_MS;
    const reason = failed ? lastLine(output) : '';
    store.patchAgent(agent.id, {
      status: 'exited',
      activity: reason ? `Não conseguiu abrir: ${reason}` : 'Saiu do escritório',
      subagents: 0,
      exitCode,
    });
    store.log(agent.id, reason ? `${agent.name} não conseguiu abrir: ${reason}` : `${agent.name} encerrou a sessão (código ${exitCode})`, 'system');
  });
}

/** O MCP do escritório para uma sessão do Claude Code (delegar a subagentes + ponte ai-memory se faltar no global). */
function officeMcpFile(agentId: string, role?: 'master' | 'worker'): string {
  const dir = path.join(DATA_DIR, 'mcp');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${agentId}.json`);
  const servers: Record<string, unknown> = { 'ai-office': { type: 'stdio', ...officeMcpServer(agentId, role) } };
  const bridge = !claudeWiring().mcp ? memoryBridge() : undefined;
  if (bridge) {
    const env = Object.fromEntries(Object.entries(bridge.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    servers['ai-office-memory'] = { type: 'stdio', command: bridge.file, args: bridge.args, env };
  }
  fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }, null, 2));
  return file;
}

function agyStatusLineEnv(): { AI_OFFICE_STATUSLINE?: string } {
  const cmd = agyUserStatusLine();
  return cmd ? { AI_OFFICE_STATUSLINE: cmd } : {};
}

/** A statusline que você configurou no Claude Code (o escritório põe a dele e roda a sua dentro). */
function userStatusLine(): { AI_OFFICE_STATUSLINE?: string } {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'settings.json'), 'utf8'));
    const cmd = s?.statusLine?.type === 'command' ? s.statusLine.command : undefined;
    return typeof cmd === 'string' && cmd.trim() ? { AI_OFFICE_STATUSLINE: cmd } : {};
  } catch {
    return {};
  }
}

// Marcadores de uma sessão do Claude em andamento. Se o servidor foi iniciado de dentro de
// uma, os agentes se achariam "filhos" dela (e, por exemplo, deixariam de salvar o histórico).
const INHERITED_SESSION_VARS = [
  'CODEX_THREAD_ID',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_TRAJECTORY_ID',
  'ANTIGRAVITY_SOURCE_METADATA',
  'ANTIGRAVITY_PROJECT_ID',
  'ANTIGRAVITY_LS_VERSION',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'ANTIGRAVITY_APP_DATA_DIR',
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'AI_AGENT',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SSE_PORT',
  // Do próprio escritório: um servidor aberto de dentro de um agente não passa o endereço do outro
  // escritório para os terminais (as sessões do Claude ganham os seus logo em seguida).
  'AI_OFFICE_URL',
  'AI_OFFICE_AGENT_ID',
  'AI_OFFICE_STATUSLINE',
];

export function cleanEnv() {
  const env = { ...process.env };
  for (const key of INHERITED_SESSION_VARS) delete env[key];
  return env;
}

export function writeInput(id: string, data: string) {
  running.get(id)?.write(data);
}

export function resize(id: string, cols: number, rows: number) {
  const proc = running.get(id);
  if (!proc || cols < 2 || rows < 2) return;
  try {
    proc.resize(Math.floor(cols), Math.floor(rows));
    resizeAgy(id, Math.floor(cols), Math.floor(rows));
  } catch {}
}

/**
 * Se há algum programa rodando no terminal (além do próprio shell), para avisar antes de fechar.
 * No Windows o node-pty não informa o processo em primeiro plano; aí sempre perguntamos.
 */
export function isBusy(id: string): boolean {
  const proc = running.get(id);
  if (!proc) return false;
  if (isWindows) return true;
  const shell = path.basename(defaultShell());
  return proc.process !== shell && !proc.process.endsWith(`/${shell}`);
}

/** Terminais que já mostraram alguma saída: no Windows, só esses o ConPTY encerra com segurança. */
const ready = new WeakSet<object>();

type Killable = { kill(): void; onData(cb: (d: string) => void): { dispose(): void } };

/**
 * Encerra o terminal. No Windows, um terminal recém-aberto ainda está conectando o ConPTY, e
 * encerrá-lo nesse meio pode derrubar o servidor: espera a primeira saída (até 3 s) antes.
 */
export function killWhenReady(proc: Killable, isReady: boolean, windows = isWindows, waitMs = 3000) {
  if (!windows || isReady) return proc.kill();
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    sub.dispose();
    try {
      proc.kill();
    } catch {}
  };
  const timer = setTimeout(go, waitMs);
  const sub = proc.onData(() => setTimeout(go, 50));
}

export function killAgent(id: string) {
  const proc = running.get(id);
  if (proc) killWhenReady(proc, ready.has(proc));
}

/** Encerra a sessão e espera o processo sair (até 5 s), para a pasta dele poder ser apagada. */
export function stopAgent(id: string): Promise<void> {
  const proc = running.get(id);
  if (!proc) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    proc.onExit(() => {
      clearTimeout(timer);
      resolve();
    });
    killWhenReady(proc, ready.has(proc));
  });
}

export function removeAgent(id: string) {
  clearFirstPrompt(id);
  killAgent(id);
  running.delete(id);
  scrollbacks.delete(id);
  store.removeAgent(id);
}

export function killAll() {
  for (const proc of running.values()) {
    try {
      proc.kill();
    } catch {}
  }
  running.clear();
}
