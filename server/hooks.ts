import path from 'node:path';
import { isAgyConversationId, readAgyPrompt, rememberAgySession } from './antigravity.ts';
import { onSessionStart, onStop } from './incidents.ts';
import { agyCommand, agyCommandDone } from './agy-prompt.ts';
import { agentMovedOn } from './permissions.ts';
import { onPostToolUse } from './live.ts';
import { store } from './store.ts';
import { readCodexPrompt } from './codex.ts';
import { sessionStartOutput, stopDecision, takeDossier, takeFirstPrompt } from './context.ts';
import { onDelegateStop } from './delegation.ts';
import { writeInput } from './agents.ts';
import { FRESH_PROMPT } from '../shared/context.ts';
import { professionFromName } from '../shared/professions.ts';
import { recordSessionProfession } from './profession-usage.ts';

interface HookBody {
  event: string;
  agentId?: string;
  payload: Record<string, any>;
}

/** Último prompt registrado por agente Antigravity (PreInvocation dispara antes de cada chamada ao modelo no turno). */
const lastAgyPrompt = new Map<string, string>();

/**
 * Transforma um evento de hook do Claude Code / Codex / Antigravity em estado do personagem.
 * Devolve a saída do hook, quando o escritório decide algo (Stop: gravar a memória; SessionStart:
 * o dossiê da sessão nova ou o contexto da sala no Antigravity).
 */
export function handleHook({ event, agentId, payload }: HookBody): object | undefined {
  const agent = agentId ? store.agents.get(agentId) : findBySession(payload.session_id ?? payload.conversationId);
  if (!agent) return undefined;
  const id = agent.id;
  if (agent.kind === 'codex') {
    if (event === 'SessionStart') {
      const valid = typeof payload.session_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.session_id);
      if (valid) recordSessionProfession(payload.session_id, agent.profession ?? professionFromName(agent.name));
      store.patchAgent(id, { ...(valid ? { sessionId: payload.session_id } : {}), status: 'idle', activity: 'Pronto para trabalhar' });
      // O contexto da sala entra como texto (o developer_instructions só aponta o arquivo); na
      // retomada ele já está na conversa. Na sessão nova com resumo, vai junto o dossiê.
      const parts: string[] = [];
      const prompt = payload.source === 'resume' ? undefined : readCodexPrompt(id);
      if (prompt) parts.push(prompt);
      const dossier = takeDossier(id, payload.session_id);
      if (dossier) {
        parts.push(dossier);
        typeFreshPrompt(id);
      } else {
        maybeTypeInitialPrompt(id, payload.source === 'resume');
      }
      return parts.length ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: parts.join('\n\n') } } : undefined;
    }
  }
  if (agent.kind === 'antigravity') {
    const convId = isAgyConversationId(payload.conversationId) ? payload.conversationId : undefined;
    if (convId) rememberAgySession(convId, typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : agent.cwd);
    // Os pedidos dele acompanham a tela do terminal (agy-prompt.ts), não os eventos.
    const callId = String(payload.toolCall?.id ?? '');
    if (event === 'PostToolUse') agyCommandDone(id, callId);
    if (event === 'Stop') {
      agyCommandDone(id);
      agentMovedOn(id);
    }
    switch (event) {
      case 'SessionStart': {
        if (convId) recordSessionProfession(convId, agent.profession ?? professionFromName(agent.name));
        store.patchAgent(id, { ...(convId ? { sessionId: convId } : {}), status: 'idle', activity: 'Pronto para trabalhar' });
        onSessionStart(id);
        // O contexto da sala e, na sessão nova com resumo, o dossiê (e o escritório digita a primeira mensagem).
        const dossier = takeDossier(id, convId);
        if (dossier) typeFreshPrompt(id);
        else maybeTypeInitialPrompt(id, payload.source === 'resume' || !!agent.sessionId);
        const steps = [readAgyPrompt(id), dossier].filter((t): t is string => !!t);
        return steps.length ? { injectSteps: steps.map((systemMessage) => ({ systemMessage: { systemMessage } })) } : {};
      }
      case 'PreInvocation': {
        const prompt = String(payload.lastUserInput ?? '').trim();
        store.patchAgent(id, {
          ...(convId && !agent.sessionId ? { sessionId: convId } : {}),
          status: 'working',
          activity: 'Pensando…',
          attentionAt: undefined,
        });
        if (prompt && lastAgyPrompt.get(id) !== prompt) {
          lastAgyPrompt.set(id, prompt);
          store.log(id, `Pedido: ${truncate(prompt, 120)}`, 'prompt');
        }
        return {};
      }
      // Os comandos aparecem ao começar; as outras ferramentas, ao terminar.
      case 'PreToolUse':
      case 'PostToolUse': {
        const toolName = String(payload.toolCall?.name ?? payload.tool_name ?? '');
        const toolInput = (payload.toolCall?.args ?? payload.tool_input ?? {}) as Record<string, any>;
        if (event === 'PostToolUse' && toolName === 'run_command') {
          if (agent.status === 'waiting') store.patchAgent(id, { status: 'working', attentionAt: undefined });
          return {};
        }
        const text = describeTool(toolName, toolInput);
        const isTask = toolName === 'invoke_subagent' || toolName === 'Task' || toolName === 'Agent';
        store.patchAgent(id, {
          ...(convId && !agent.sessionId ? { sessionId: convId } : {}),
          status: 'working',
          activity: text,
          attentionAt: undefined,
          subagents: agent.subagents + (isTask ? 1 : 0),
          ...(isTask ? { helpers: [...(agent.helpers ?? []), String(toolInput.Role ?? toolInput.description ?? toolInput.TypeName ?? 'ajudante').slice(0, 80)].slice(-10) } : {}),
        });
        store.log(id, text, 'tool');
        if (event === 'PreToolUse') {
          agyCommand(id, callId, toolInput);
          return {}; // o office-hook.mjs responde "ask": a decisão continua com o Antigravity
        }
        return {};
      }
      case 'Stop': {
        // Contexto grande com o cache quente: antes de parar, o agente registra o que importa. Só
        // no fim normal do pedido (não quando foi cancelado, deu erro ou bateu um limite).
        const normal = !payload.terminationReason || payload.terminationReason === 'NO_TOOL_CALL';
        const output = normal ? stopDecision(agent, payload) : undefined;
        if (output) return output;
        lastAgyPrompt.delete(id);
        store.patchAgent(id, { status: 'done', activity: 'Terminou!', subagents: 0, attentionAt: Date.now() });
        store.log(id, 'Terminou o pedido', 'done');
        onDelegateStop(id, payload);
        onStop(id, payload);
        return {};
      }
      default:
        return {};
    }
  }
  // O agente seguiu adiante (a ferramenta rodou, chegou outro pedido, terminou): o que estava
  // esperando resposta no escritório foi respondido no terminal.
  if (['PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionEnd'].includes(event)) agentMovedOn(id);

  switch (event) {
    case 'SessionStart': {
      store.patchAgent(id, { status: 'idle', activity: 'Pronto para trabalhar' });
      onSessionStart(id);
      const output = sessionStartOutput(id, payload.session_id);
      if (output) typeFreshPrompt(id);
      else maybeTypeInitialPrompt(id, payload.source === 'resume');
      return output;
    }

    case 'UserPromptSubmit': {
      const prompt = String(payload.prompt ?? '').trim();
      store.patchAgent(id, { status: 'working', activity: 'Pensando…', attentionAt: undefined });
      if (prompt) store.log(id, `Pedido: ${truncate(prompt, 120)}`, 'prompt');
      break;
    }

    case 'PreToolUse': {
      const text = describeTool(payload.tool_name, payload.tool_input ?? {});
      const isTask = payload.tool_name === 'Task' || payload.tool_name === 'Agent';
      const input = payload.tool_input ?? {};
      store.patchAgent(id, {
        status: 'working',
        activity: text,
        attentionAt: undefined,
        subagents: agent.subagents + (isTask ? 1 : 0),
        // Ajudantes: a descrição de cada um, para os detalhes (os 10 mais recentes).
        ...(isTask ? { helpers: [...(agent.helpers ?? []), String(input.description ?? input.subagent_type ?? 'ajudante').slice(0, 80)].slice(-10) } : {}),
        ...todosFrom(payload.tool_name, input, agent.todos),
      });
      store.log(id, text, 'tool');
      break;
    }

    case 'PostToolUse':
      onPostToolUse(agent, payload);
      // Se estava esperando permissão, a ferramenta rodou: voltou ao trabalho.
      if (agent.status === 'waiting') store.patchAgent(id, { status: 'working', attentionAt: undefined });
      break;

    case 'Notification': {
      const message = String(payload.message ?? '');
      const type = String(payload.notification_type ?? '');
      if (type === 'permission_prompt' || /permission|permissão|approve/i.test(message)) {
        store.patchAgent(id, { status: 'waiting', activity: message || 'Precisa de aprovação', attentionAt: Date.now() });
        store.log(id, `✋ ${message || 'Precisa de aprovação'}`, 'waiting');
      }
      break;
    }

    case 'Stop': {
      // Contexto grande com o cache quente: antes de parar, o agente grava o que importa.
      const output = stopDecision(agent, payload);
      if (output) return output;
      store.patchAgent(id, { status: 'done', activity: 'Terminou!', subagents: 0, attentionAt: Date.now() });
      store.log(id, 'Terminou o pedido', 'done');
      // Subagente delegado por outro agente: a resposta fica guardada para quem delegou.
      onDelegateStop(id, payload);
      // Na sala de guerra, a resposta vai para o chat e a próxima mensagem da fila é digitada.
      onStop(id, payload);
      break;
    }

    case 'SubagentStop':
      store.patchAgent(id, { subagents: Math.max(0, agent.subagents - 1), helpers: (agent.helpers ?? []).slice(1) });
      break;
  }
  return undefined;
}

/** Espera o terminal da sessão nova ficar pronto antes de digitar a primeira mensagem. */
const FRESH_PROMPT_DELAY_MS = 1500;

/** Digita uma mensagem no terminal depois que a interface do agente terminou de abrir. */
function typePrompt(id: string, prompt: string) {
  setTimeout(() => {
    writeInput(id, prompt);
    setTimeout(() => writeInput(id, '\r'), 200);
  }, FRESH_PROMPT_DELAY_MS);
}

/** Sessão nova com resumo: o escritório digita a primeira mensagem, e ela começa contando o que sabe. */
function typeFreshPrompt(id: string) {
  // Subagente delegado: a mensagem é "faça a tarefa"; sessão nova com resumo: o FRESH_PROMPT.
  typePrompt(id, takeFirstPrompt(id) ?? FRESH_PROMPT);
}

/** Mensagem inicial sem dossiê (ex.: `/grill-with-docs` ao abrir Odin num projeto novo); nunca em retomadas. */
function maybeTypeInitialPrompt(id: string, isResume: boolean) {
  const prompt = takeFirstPrompt(id);
  if (prompt && !isResume) typePrompt(id, prompt);
}

type Todo = NonNullable<import('../shared/types.ts').Agent['todos']>[number];
const TODO_STATUS = new Set(['pending', 'in_progress', 'completed']);

/**
 * Lista de tarefas do agente: o TodoWrite manda a lista inteira; as ferramentas de tarefas mais
 * novas (TaskCreate / TaskUpdate) criam uma de cada vez e mudam o estado pelo título.
 */
export function todosFrom(tool: string, input: Record<string, any>, current: Todo[] = []): { todos?: Todo[] } {
  const clean = (t: any): Todo | undefined => {
    const content = String(t?.content ?? t?.subject ?? '').trim();
    if (!content) return undefined;
    const status = TODO_STATUS.has(t?.status) ? t.status : 'pending';
    return { content: content.slice(0, 200), status, ...(t?.activeForm ? { activeForm: String(t.activeForm).slice(0, 200) } : {}) };
  };
  if (tool === 'TodoWrite' && Array.isArray(input.todos)) return { todos: input.todos.map(clean).filter((t: Todo | undefined): t is Todo => !!t).slice(0, 50) };
  if (tool === 'TaskCreate') {
    const t = clean(input);
    return t ? { todos: [...current, t].slice(-50) } : {};
  }
  if (tool === 'TaskUpdate' && input.subject && TODO_STATUS.has(input.status)) {
    return { todos: current.map((t) => (t.content === String(input.subject).trim() ? { ...t, status: input.status } : t)) };
  }
  return {};
}

function findBySession(sessionId: unknown) {
  if (typeof sessionId !== 'string') return undefined;
  return [...store.agents.values()].find((a) => a.sessionId === sessionId);
}

export function describeTool(tool: string, input: Record<string, any>): string {
  const file = (p: unknown) => (typeof p === 'string' ? path.basename(p) : '');
  switch (tool) {
    case 'Read':
    case 'read_file':
    case 'view_file':
    case 'view_file_outline':
    case 'view_code_item':
      return `Lendo ${file(input.file_path ?? input.Path ?? input.AbsolutePath)}`;
    case 'Edit':
    case 'MultiEdit':
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return `Editando ${file(input.file_path ?? input.Path ?? input.TargetFile)}`;
    case 'Write':
    case 'write_file':
    case 'write_to_file':
      return `Escrevendo ${file(input.file_path ?? input.Path ?? input.TargetFile)}`;
    case 'NotebookEdit':
      return `Editando ${file(input.notebook_path)}`;
    case 'Bash':
    case 'run_command':
      return `Rodando: ${truncate(input.description || input.toolSummary || input.command || input.CommandLine || '', 60)}`;
    case 'Grep':
    case 'grep_search':
      return `Buscando "${truncate(input.pattern ?? input.Query ?? '', 40)}"`;
    case 'Glob':
    case 'find_by_name':
    case 'list_dir':
      return `Procurando ${truncate(input.pattern ?? input.Pattern ?? file(input.DirectoryPath) ?? '', 40)}`;
    case 'WebFetch':
    case 'read_url_content':
      return `Lendo ${truncate(input.url ?? input.Url ?? 'página web', 50)}`;
    case 'WebSearch':
    case 'search_web':
      return `Pesquisando "${truncate(input.query ?? '', 40)}"`;
    case 'Task':
    case 'Agent':
    case 'invoke_subagent':
      return `Chamou ajudante: ${truncate(input.description ?? input.Role ?? input.TypeName ?? '', 50)}`;
    case 'TodoWrite':
      return 'Organizando tarefas';
    default:
      return tool?.startsWith('mcp__') ? `Usando ${tool.split('__').slice(1).join(' › ')}` : `Usando ${tool}`;
  }
}

function truncate(s: string, n: number) {
  const one = s.replace(/\s+/g, ' ');
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}
