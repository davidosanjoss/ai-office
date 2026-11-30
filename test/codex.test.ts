import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { codexContextFromLines, codexDigest, findCodexRollout, setCodexPrompt } from '../server/codex.ts';
import { contextInfo, savedFile, setPendingDossier } from '../server/context.ts';
import { handleHook } from '../server/hooks.ts';
import { store } from '../server/store.ts';
import { CONTEXT_LIMIT, SAVED_HEADING } from '../shared/context.ts';
import type { Agent } from '../shared/types.ts';

const tmp = process.env.AI_OFFICE_TMP!;
const codexDir = process.env.AI_OFFICE_CODEX_DIR!;

/** Linhas de um rollout do Codex, no formato que o CLI grava. */
const meta = (id: string) => JSON.stringify({ timestamp: '2026-11-24T10:00:00.000Z', type: 'session_meta', payload: { id, cwd: '/proj/app' } });
const turn = (model: string) => JSON.stringify({ timestamp: '2026-11-24T10:00:01.000Z', type: 'turn_context', payload: { model, cwd: '/proj/app' } });
const userMsg = (text: string) => JSON.stringify({ timestamp: '2026-11-24T10:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
const tokenCount = (input: number, output: number, at: Date) =>
  JSON.stringify({
    timestamp: at.toISOString(),
    type: 'event_msg',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, cached_input_tokens: input - 100, output_tokens: output }, total_token_usage: {} } },
  });
const taskComplete = (text: string) => JSON.stringify({ timestamp: '2026-11-24T10:00:09.000Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: text } });

function codexAgent(sessionId: string): Agent {
  const a: Agent = { id: `cx-${sessionId.slice(0, 4)}`, kind: 'codex', roomId: 'r1', name: 'Caio', cwd: '/proj/app', sessionId, status: 'working', activity: '', subagents: 0, createdAt: Date.now() };
  store.putAgent(a);
  return a;
}

function writeRollout(sessionId: string, lines: string[]): string {
  const dir = path.join(codexDir, 'sessions', '2026', '11', '24');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-11-24T10-00-00-${sessionId}.jsonl`);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

describe('Codex: contexto lido do rollout, sem modelo', () => {
  it('tamanho da conversa, modelo, pedidos (sem o contexto do ambiente) e a última resposta', () => {
    const lines = [
      meta('s'),
      turn('gpt-6.2-sol'),
      userMsg('<environment_context>\n  <cwd>/proj/app</cwd>\n</environment_context>'),
      userMsg('arrume o teste'),
      tokenCount(1000, 50, new Date('2026-11-24T10:00:03Z')),
      userMsg('agora suba o PR'),
      tokenCount(612_000, 900, new Date('2026-11-24T10:05:00Z')),
      taskComplete('PR aberto.'),
    ];
    expect(codexContextFromLines(lines)).toEqual({ tokens: 612_900, lastAt: Date.parse('2026-11-24T10:05:00Z'), ttlMs: 5 * 60_000, model: 'gpt-6.2-sol' });
    expect(codexDigest(lines)).toEqual({ prompts: ['arrume o teste', 'agora suba o PR'], lastAnswer: 'PR aberto.' });
    expect(codexContextFromLines([meta('s')])).toBeUndefined();
  });

  it('acha o rollout da sessão pelo ID', () => {
    const id = '01a20997-90e0-7522-bb63-b1217cd25562';
    const file = writeRollout(id, [meta(id)]);
    expect(findCodexRollout(id)).toBe(file);
    expect(findCodexRollout('00000000-0000-0000-0000-000000000000')).toBeUndefined();
    expect(findCodexRollout('')).toBeUndefined();
  });
});

describe('Codex: hooks do contexto grande', () => {
  beforeEach(() => store.agents.clear());

  it('passou do limite com o cache quente: o Stop pede o registro (block), e o escritório grava a resposta', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const a = codexAgent(id);
    const file = writeRollout(id, [meta(id), turn('gpt-6.2-sol'), userMsg('continua'), tokenCount(CONTEXT_LIMIT + 10_000, 100, new Date())]);

    const out = handleHook({ event: 'Stop', agentId: a.id, payload: { session_id: id, transcript_path: file, stop_hook_active: false, last_assistant_message: 'ok' } }) as any;
    expect(out).toMatchObject({ decision: 'block' });
    expect(out.reason).toContain(SAVED_HEADING);
    expect(store.agents.get(a.id)?.contextSaved).toBe(true);

    // A vez seguinte é o registro: o Stop vem com stop_hook_active e a resposta no last_assistant_message.
    const answer = `Pronto.\n\n${SAVED_HEADING}\n\n- Falta o PR.`;
    expect(handleHook({ event: 'Stop', agentId: a.id, payload: { session_id: id, transcript_path: file, stop_hook_active: true, last_assistant_message: answer } })).toBeUndefined();
    expect(fs.readFileSync(savedFile(a.id), 'utf8')).toBe(`${SAVED_HEADING}\n\n- Falta o PR.\n`);
    expect(store.agents.get(a.id)?.status).toBe('done');
  });

  it('na volta com o cache frio, a conversa grande do Codex pede a escolha (sessão nova ou retomar)', () => {
    const id = '22222222-2222-4333-8444-555555555555';
    const a = codexAgent(id);
    writeRollout(id, [meta(id), turn('gpt-6.2-sol'), tokenCount(CONTEXT_LIMIT + 10_000, 100, new Date(Date.now() - 2 * 3600_000))]);
    const info = contextInfo(store.agents.get(a.id)!);
    expect(info).toMatchObject({ choice: 'perguntar', model: 'gpt-6.2-sol' });
    // Preço sem escrita de cache (OpenAI): reler a conversa fria custa a entrada cheia.
    const costs = (info as { costs?: { retomar: number; nova: number } }).costs!;
    expect(costs.retomar).toBeGreaterThan(costs.nova);
  });

  it('regressão: o Codex recebe o contexto da sala como texto no SessionStart (antes só um pedido para ler o arquivo)', () => {
    const a = codexAgent('');
    const promptFile = path.join(tmp, 'prompt-codex.md');
    fs.writeFileSync(promptFile, '# Sala App\n\nVocê trabalha no projeto app.');
    setCodexPrompt(a.id, promptFile);
    const id = '33333333-2222-4333-8444-555555555555';

    const out = handleHook({ event: 'SessionStart', agentId: a.id, payload: { session_id: id, source: 'startup' } }) as any;
    expect(out).toEqual({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: '# Sala App\n\nVocê trabalha no projeto app.' } });
    expect(store.agents.get(a.id)).toMatchObject({ sessionId: id, status: 'idle' });
    // Na retomada o contexto já está na conversa.
    expect(handleHook({ event: 'SessionStart', agentId: a.id, payload: { session_id: id, source: 'resume' } })).toBeUndefined();
  });

  it('sessão nova com resumo: o SessionStart leva o contexto da sala e o dossiê, uma vez', () => {
    const a = codexAgent('');
    const promptFile = path.join(tmp, 'prompt-codex2.md');
    fs.writeFileSync(promptFile, '# Sala App');
    setCodexPrompt(a.id, promptFile);
    // No Codex o ID da sessão nova só nasce nela: o dossiê pendente vale para a próxima.
    setPendingDossier(a.id, '', '# Continuação: resumo do escritório para Caio');
    const id = '44444444-2222-4333-8444-555555555555';
    const out = handleHook({ event: 'SessionStart', agentId: a.id, payload: { session_id: id, source: 'startup' } }) as any;
    expect(out.hookSpecificOutput.additionalContext).toBe('# Sala App\n\n# Continuação: resumo do escritório para Caio');
    expect((handleHook({ event: 'SessionStart', agentId: a.id, payload: { session_id: id, source: 'startup' } }) as any).hookSpecificOutput.additionalContext).toBe('# Sala App');
  });
});
