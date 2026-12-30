import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CACHE_TTL_5M_MS, type ContextState } from '../shared/context.ts';
import type { Agent } from '../shared/types.ts';
import { type PlanUsage, type UsageRecord, parseCodexLimits } from '../shared/usage.ts';
import { codexMemory } from './memory.ts';
import { CODEX_DIR, officeMcpServer } from './platform.ts';

const hookScript = fileURLToPath(new URL('../hooks/office-hook.mjs', import.meta.url));
const permissionScript = fileURLToPath(new URL('../hooks/office-permission.mjs', import.meta.url));
const lifecycle = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'PostToolUse', 'Stop'];

export function codexArgs(agent: Agent, resume: boolean, model: string | undefined, instructionsFile: string): string[] {
  const args = resume ? ['resume'] : [];
  args.push('--no-daemon', '--no-alt-screen');
  if (model) args.push('--model', model);
  const config = (key: string, value: unknown) => args.push('-c', `${key}=${JSON.stringify(value)}`);
  config('developer_instructions', `Leia as instruções da sua sala em ${instructionsFile}.`);
  const run = (script: string) => process.platform === 'win32'
    ? `"${process.execPath}" "${script}"`
    : [process.execPath, script].map((part) => "'" + part.replaceAll("'", "'\\''") + "'").join(' ');
  for (const event of lifecycle) {
    // As chaves do TOML são fixas. JSON serve para escapar o valor da string.
    // Stop e SessionStart esperam a decisão do escritório (o dossiê pode levar alguns segundos).
    // O PermissionRequest espera a sua resposta no escritório, até 30 minutos.
    const asks = event === 'PermissionRequest';
    const timeout = asks ? 1860 : event === 'Stop' || event === 'SessionStart' ? 10 : 5;
    const command = asks ? run(permissionScript) : `${run(hookScript)} ${event}`;
    args.push('-c', `hooks.${event}=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=${timeout}}]}]`);
  }
  // O MCP do escritório (delegar a subagentes). O Codex não repassa o ambiente aos MCPs: as variáveis vão explícitas.
  const office = officeMcpServer(agent.id, agent.role);
  config('mcp_servers.ai-office.command', office.command);
  config('mcp_servers.ai-office.args', office.args);
  for (const [key, value] of Object.entries(office.env ?? {})) config(`mcp_servers.ai-office.env.${key}`, value);
  // O aguardar espera até 240 s (o padrão do Codex desiste em 60).
  args.push('-c', 'mcp_servers.ai-office.tool_timeout_sec=300');
  const memory = codexMemory();
  if (memory) {
    config('mcp_servers.ai-office-memory.command', memory.file);
    config('mcp_servers.ai-office-memory.args', memory.args);
    for (const [key, value] of Object.entries(memory.env)) config(`mcp_servers.ai-office-memory.env.${key}`, value);
  }
  if (resume) args.push(agent.sessionId);
  return args;
}

export interface CodexUsageState {
  session?: string;
  cwd?: string;
  model?: string;
  totals?: string;
}

export function codexUsageLine(line: string, state: CodexUsageState): UsageRecord | undefined {
  let event: any;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  const p = event?.payload;
  if (!p) return;
  if (event.type === 'session_meta') {
    state.session = p.id;
    state.cwd = p.cwd;
    return;
  }
  if (event.type === 'turn_context') {
    state.model = p.model;
    return;
  }
  if (event.type !== 'event_msg' || p.type !== 'token_count' || !p.info?.last_token_usage) return;
  const total = p.info.total_token_usage;
  const snapshot = total && [total.input_tokens, total.output_tokens, total.reasoning_output_tokens, total.cached_input_tokens].join(':');
  if (!snapshot || !state.session || snapshot === state.totals) return;
  const ts = Date.parse(event.timestamp);
  if (!Number.isFinite(ts)) return;
  state.totals = snapshot;
  const u = p.info.last_token_usage;
  const cacheRead = Math.min(u.cached_input_tokens ?? 0, u.input_tokens ?? 0);
  return {
    source: 'codex', id: `${state.session}:${snapshot}`, session: state.session, ts,
    cwd: state.cwd ?? '', model: state.model ?? 'desconhecido',
    input: (u.input_tokens ?? 0) - cacheRead,
    output: (u.output_tokens ?? 0) + (p.info.last_usage_includes_reasoning === false ? u.reasoning_output_tokens ?? 0 : 0),
    cacheRead, cacheWrite5m: 0, cacheWrite1h: 0,
  };
}

/** Os limites do plano numa linha do rollout (evento token_count com rate_limits), com a hora do evento. */
export function codexLimitsLine(line: string): (PlanUsage & { planType?: string }) | undefined {
  if (!line.includes('"rate_limits"')) return undefined;
  try {
    const event = JSON.parse(line);
    const ts = Date.parse(event?.timestamp);
    if (event?.type !== 'event_msg' || !Number.isFinite(ts)) return undefined;
    return parseCodexLimits(event.payload?.rate_limits, ts);
  } catch {
    return undefined;
  }
}

// ---------- contexto grande ----------

/** Instruções da sala de cada agente Codex: entram no SessionStart (additionalContext). */
const promptFiles = new Map<string, string>();

export function setCodexPrompt(agentId: string, file: string) {
  promptFiles.set(agentId, file);
}

export function readCodexPrompt(agentId: string): string | undefined {
  const file = promptFiles.get(agentId);
  try {
    return file ? fs.readFileSync(file, 'utf8').trim() || undefined : undefined;
  } catch {
    return undefined;
  }
}

/** O rollout de uma sessão do Codex (~/.codex/sessions/AAAA/MM/DD/rollout-...-<id>.jsonl, ou os arquivados). */
export function findCodexRollout(sessionId: string, codexDir = CODEX_DIR): string | undefined {
  if (!sessionId) return undefined;
  const suffix = `-${sessionId}.jsonl`;
  const walk = (dir: string, depth: number): string | undefined => {
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    // Do mais novo para o mais antigo: as pastas são datas.
    for (const item of items.sort((a, b) => b.name.localeCompare(a.name))) {
      const full = path.join(dir, item.name);
      if (item.isFile() && item.name.endsWith(suffix)) return full;
      if (item.isDirectory() && depth < 4) {
        const found = walk(full, depth + 1);
        if (found) return found;
      }
    }
    return undefined;
  };
  return walk(path.join(codexDir, 'sessions'), 0) ?? walk(path.join(codexDir, 'archived_sessions'), 0);
}

/**
 * Tamanho da conversa na última resposta do Codex: o `last_token_usage` do último `token_count`
 * (tudo que entrou nela, cache incluso, mais o que ela escreveu). O cache da OpenAI dura minutos.
 */
export function codexContextFromLines(lines: string[]): ContextState | undefined {
  let model = '';
  for (const l of lines) {
    if (!l.includes('"turn_context"')) continue;
    try {
      model = String(JSON.parse(l)?.payload?.model ?? model);
    } catch {}
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"token_count"')) continue;
    let d: any;
    try {
      d = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const u = d?.payload?.info?.last_token_usage;
    const ts = Date.parse(d?.timestamp);
    if (d?.type !== 'event_msg' || !u || !Number.isFinite(ts)) continue;
    const n = (v: unknown) => (typeof v === 'number' && v > 0 ? v : 0);
    return { tokens: n(u.input_tokens) + n(u.output_tokens), lastAt: ts, ttlMs: CACHE_TTL_5M_MS, model };
  }
  return undefined;
}

/** Pedidos do usuário e a última resposta num rollout do Codex (o contexto do ambiente, entre <tags>, não é pedido). */
export function codexDigest(lines: string[], maxPrompts = 8): { prompts: string[]; lastAnswer?: string } {
  const prompts: string[] = [];
  let lastAnswer: string | undefined;
  for (const l of lines) {
    let d: any;
    try {
      d = JSON.parse(l);
    } catch {
      continue;
    }
    const p = d?.payload;
    if (d?.type === 'response_item' && p?.type === 'message' && Array.isArray(p.content)) {
      const text = p.content
        .filter((b: any) => typeof b?.text === 'string')
        .map((b: any) => b.text)
        .join('\n')
        .trim();
      if (!text) continue;
      if (p.role === 'user' && !/^\s*</.test(text) && !text.startsWith('[AI Office]')) prompts.push(text);
      else if (p.role === 'assistant') lastAnswer = text;
    } else if (d?.type === 'event_msg' && p?.type === 'task_complete' && typeof p.last_agent_message === 'string' && p.last_agent_message.trim()) {
      lastAnswer = p.last_agent_message.trim();
    }
  }
  return { prompts: prompts.slice(-maxPrompts), ...(lastAnswer ? { lastAnswer } : {}) };
}
