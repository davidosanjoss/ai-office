// Política de contexto grande no servidor (a regra está em shared/context.ts): lê o tamanho da
// conversa no arquivo de cada CLI (transcript do Claude, rollout do Codex, transcript do
// Antigravity), decide o hook Stop (gravar a memória enquanto o cache vale) e monta o dossiê que a
// sessão nova recebe no hook SessionStart. Nada disso gasta modelo: o resumo é do próprio agente,
// e o dossiê é montado pelo escritório lendo os arquivos.

import fs from 'node:fs';
import path from 'node:path';
import {
  type ContextPolicy,
  type ContextState,
  DEFAULT_CONTEXT_POLICY,
  contextFromLines,
  dossierText,
  isLarge,
  returnChoice,
  returnCosts,
  saveReason,
  savedFromAnswer,
  shouldSaveOnStop,
  transcriptDigest,
} from '../shared/context.ts';
import { priceFor } from '../shared/usage.ts';
import type { Agent } from '../shared/types.ts';
import { findTranscript } from './discover.ts';
import { agyContextFromLines, agyDigest, agyTranscriptFile } from './antigravity.ts';
import { codexContextFromLines, codexDigest, findCodexRollout } from './codex.ts';
import { gitInfo } from './git.ts';
import { agyHasMemory, claudeWiring, codexMemory } from './memory.ts';
import { DATA_DIR } from './platform.ts';
import { store } from './store.ts';
import { prices } from './usage.ts';

/** Onde o escritório guarda o que os agentes registram ao passar do limite, e os dossiês das sessões novas. */
export const CONTEXT_DIR = path.join(DATA_DIR, 'contexto');
export const savedFile = (agentId: string) => path.join(CONTEXT_DIR, `${agentId}.md`);
export const dossierFile = (agentId: string) => path.join(CONTEXT_DIR, `${agentId}-dossie.md`);

/** As últimas linhas completas de um arquivo (lê só o fim: transcripts passam de dezenas de MB). */
export function tailLines(file: string, bytes = 4 * 1024 * 1024): string[] {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return lines.filter((l) => l.trim());
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function policyOf(agent: Agent): ContextPolicy {
  const room = store.rooms.get(agent.roomId);
  return store.floors.get(room?.floorId ?? '')?.defaults?.context ?? DEFAULT_CONTEXT_POLICY;
}

/** O arquivo da conversa do agente: o caminho que o hook mandou, ou o da sessão dele em cada CLI. */
export function transcriptOf(agent: Agent, hint?: unknown): string | undefined {
  if (typeof hint === 'string' && hint && fs.existsSync(hint)) return hint;
  if (!agent.sessionId) return undefined;
  if (agent.kind === 'codex') return findCodexRollout(agent.sessionId);
  if (agent.kind === 'antigravity') return agyTranscriptFile(agent.sessionId);
  return findTranscript(agent.sessionId);
}

/** O caminho do transcript no payload do hook (o Antigravity usa camelCase). */
const hintOf = (payload: Record<string, any>) => payload.transcript_path ?? payload.transcriptPath;

export function contextOf(agent: Agent, hint?: unknown): ContextState | undefined {
  if (agent.kind === 'shell') return undefined;
  const file = transcriptOf(agent, hint);
  if (!file) return undefined;
  const lines = tailLines(file, 2 * 1024 * 1024);
  if (agent.kind === 'codex') return codexContextFromLines(lines);
  if (agent.kind === 'antigravity') return agyContextFromLines(lines);
  return contextFromLines(lines);
}

/** Pedidos e última resposta, no formato de cada CLI. */
export function digestOf(agent: Agent, lines: string[]): { prompts: string[]; lastAnswer?: string } {
  if (agent.kind === 'codex') return codexDigest(lines);
  if (agent.kind === 'antigravity') return agyDigest(lines);
  return transcriptDigest(lines);
}

/** O agente tem o ai-memory ligado (cada CLI tem a sua configuração). */
function memoryOf(agent: Agent): boolean {
  if (agent.kind === 'codex') return !!codexMemory();
  if (agent.kind === 'antigravity') return agyHasMemory();
  return claudeWiring().mcp;
}

/** O Stop é a continuação de um pedido do próprio hook (stop_hook_active; no Antigravity, continuationActive). */
const continuing = (payload: Record<string, any>) => payload.stop_hook_active === true || payload.continuationActive === true;

/**
 * Hook Stop: a saída que bloqueia a parada e pede para gravar a memória, ou undefined. Abaixo do
 * limite, a marca de "já pediu" volta a zero (depois de um /compact, a próxima travessia pede de novo).
 */
export function stopDecision(agent: Agent, payload: Record<string, any>, now = Date.now()): object | undefined {
  if (agent.kind === 'shell') return undefined;
  // O Stop da vez em que o agente registrou o que importa: o escritório grava a resposta dele.
  if (continuing(payload) && awaitingSave.delete(agent.id)) {
    saveAnswer(agent, payload);
    return undefined;
  }
  const state = contextOf(agent, hintOf(payload));
  if (!isLarge(state)) {
    if (agent.contextSaved) store.patchAgent(agent.id, { contextSaved: false });
    return undefined;
  }
  const save = shouldSaveOnStop({ state, policy: policyOf(agent), saved: !!agent.contextSaved, stopHookActive: continuing(payload), now });
  if (!save) return undefined;
  store.patchAgent(agent.id, { contextSaved: true, status: 'working', activity: 'Gravando o que importa antes de parar…' });
  store.log(agent.id, `🧠 Contexto em ${Math.round(state!.tokens / 1000)} mil tokens: ${agent.name} grava o que importa enquanto o cache vale`, 'system');
  awaitingSave.add(agent.id);
  const reason = saveReason({ memory: memoryOf(agent), tokens: state!.tokens });
  // Claude Code e Codex seguram a parada com "block"; o Antigravity, com "continue".
  return agent.kind === 'antigravity' ? { decision: 'continue', reason } : { decision: 'block', reason };
}

/** Agentes a quem o Stop pediu o registro: o próximo Stop (com stop_hook_active) traz a resposta. */
const awaitingSave = new Set<string>();

/** Grava em ~/.ai-office/contexto/<agente>.md a última resposta do agente (o registro que o Stop pediu). */
function saveAnswer(agent: Agent, payload: Record<string, any>) {
  let answer = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : undefined;
  if (!answer) {
    const file = transcriptOf(agent, hintOf(payload));
    answer = file ? digestOf(agent, tailLines(file, 512 * 1024)).lastAnswer : undefined;
  }
  const saved = savedFromAnswer(answer);
  if (!saved) return;
  fs.mkdirSync(CONTEXT_DIR, { recursive: true });
  fs.writeFileSync(savedFile(agent.id), saved);
  store.log(agent.id, `🧠 ${agent.name} registrou o que importa (${path.basename(savedFile(agent.id))})`, 'system');
}

/** O que a interface mostra na volta de um agente. */
export function contextInfo(agent: Agent, now = Date.now()) {
  const state = contextOf(agent);
  const policy = policyOf(agent);
  if (!state) return { policy, choice: 'retomar' as const };
  const costs = returnCosts(state, priceFor(state.model, prices()));
  return { policy, choice: returnChoice(state, policy, now), tokens: state.tokens, lastAt: state.lastAt, ttlMs: state.ttlMs, model: state.model, ...(costs ? { costs } : {}) };
}

/** Monta o dossiê da sessão nova (sem modelo) e o grava em ~/.ai-office/contexto para você ver. */
export async function buildDossier(agent: Agent): Promise<string> {
  const transcript = transcriptOf(agent) ?? '(a conversa anterior não chegou a ser salva)';
  const lines = fs.existsSync(transcript) ? tailLines(transcript) : [];
  const digest = digestOf(agent, lines);
  const git = await gitInfo(agent.cwd).catch(() => undefined);
  let saved: string | undefined;
  try {
    saved = fs.readFileSync(savedFile(agent.id), 'utf8');
  } catch {}
  const text = dossierText({
    agentName: agent.name,
    transcript,
    ...(saved ? { saved, savedFile: savedFile(agent.id) } : {}),
    prompts: digest.prompts,
    ...(digest.lastAnswer ? { lastAnswer: digest.lastAnswer } : {}),
    todos: agent.todos ?? [],
    ...(git?.branch ? { branch: git.branch } : {}),
    files: (git?.files ?? []).map((f) => f.path),
    memory: memoryOf(agent),
    tokens: contextOf(agent)?.tokens,
  });
  fs.mkdirSync(CONTEXT_DIR, { recursive: true });
  fs.writeFileSync(dossierFile(agent.id), text);
  return text;
}

// A sessão nova recebe o dossiê no primeiro SessionStart dela.
const pending = new Map<string, { sessionId: string; text: string }>();
/** A primeira mensagem que o escritório digita quando o dossiê entra (sem ela, o FRESH_PROMPT). */
const firstPrompts = new Map<string, string>();

export function setPendingDossier(agentId: string, sessionId: string, text: string, prompt?: string) {
  pending.set(agentId, { sessionId, text });
  if (prompt) firstPrompts.set(agentId, prompt);
  else firstPrompts.delete(agentId);
}

/** Agenda uma primeira mensagem para ser digitada no primeiro SessionStart (ex.: `/grill-with-docs` do Odin). */
export function setFirstPrompt(agentId: string, prompt: string) {
  firstPrompts.set(agentId, prompt);
}

/** Cancela uma primeira mensagem pendente (usado ao retomar ou remover o agente). */
export function clearFirstPrompt(agentId: string) {
  firstPrompts.delete(agentId);
}

/** A mensagem a digitar depois que a sessão abrir, uma vez. */
export function takeFirstPrompt(agentId: string): string | undefined {
  const p = firstPrompts.get(agentId);
  firstPrompts.delete(agentId);
  return p;
}

/**
 * O dossiê da sessão nova, uma vez. No Claude o ID da sessão é escolhido pelo escritório e precisa
 * bater; no Codex e no Antigravity o ID só nasce na sessão, então o pendente vem sem ID (vale a próxima).
 */
export function takeDossier(agentId: string, sessionId: unknown): string | undefined {
  const p = pending.get(agentId);
  if (!p || (p.sessionId && typeof sessionId === 'string' && sessionId && sessionId !== p.sessionId)) return undefined;
  pending.delete(agentId);
  return p.text;
}

/** Hook SessionStart do Claude: o additionalContext com o dossiê, uma vez, só para a sessão nova. */
export function sessionStartOutput(agentId: string, sessionId: unknown): object | undefined {
  const text = takeDossier(agentId, sessionId);
  return text ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } } : undefined;
}
