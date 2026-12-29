// Rotas que o Arx usa no celular: consumo, revisão e memória.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../server/app.ts';
import { lastTest } from '../server/mobile.ts';
import { recordPlan, resetPlan } from '../server/plan.ts';
import { quota } from '../server/quota.ts';

const MIN = 60_000;

describe('quota', () => {
  const now = 1_800_000_000_000;
  const plan = (usedPct: number, updatedAt: number, resetsAt = now + 300 * MIN) => ({ fiveHour: { usedPct, resetsAt }, updatedAt });

  it('só projeta o fim da cota a partir de duas medições da mesma janela', () => {
    expect(quota('t1', undefined, now)).toEqual([]);
    expect(quota('t1', plan(40, now), now)).toMatchObject([{ source: 't1', key: 'fiveHour', remaining: 60, projected: undefined, sufficient: false }]);
    // 10% em 10 minutos: os 50% que restam duram 50.
    const later = now + 10 * MIN;
    expect(quota('t1', plan(50, later), later)[0]).toMatchObject({ remaining: 50, projected: later + 50 * MIN, sufficient: false });
  });

  it('avisa que a cota basta quando a janela reinicia antes', () => {
    const reset = now + 20 * MIN;
    quota('t2', plan(40, now, reset), now);
    const later = now + 10 * MIN;
    expect(quota('t2', plan(41, later, reset), later)[0]).toMatchObject({ projected: undefined, sufficient: true });
  });
});

describe('lastTest', () => {
  const call = (id: string, command: string) => JSON.stringify({ message: { content: [{ type: 'tool_use', id, input: { command } }] } });
  const result = (id: string, is_error: boolean) => JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: id, is_error }] } });

  it('vale o último resultado de um comando de teste, não o que o agente escreveu', () => {
    expect(lastTest([call('a', 'npm test'), result('a', false), call('b', 'go test ./...'), result('b', true)])).toEqual({ command: 'go test ./...', passed: false });
    expect(lastTest([call('a', 'echo tool_use'), result('a', false), 'tool_use {quebrado'])).toBeUndefined();
    const out = [
      { type: 'function_call', call_id: 'c', arguments: '{"cmd":"pytest -q"}' },
      { type: 'function_call_output', call_id: 'c', output: 'Process exited with code 0' },
    ].map((payload) => JSON.stringify({ type: 'response_item', payload }));
    expect(lastTest(out)).toEqual({ command: 'pytest -q', passed: true });
  });
});

describe('rotas /api/mobile', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ port: 7420 });
  });
  afterAll(async () => {
    resetPlan();
    await app.close();
  });
  const get = (url: string) => app.inject({ method: 'GET', url, headers: { host: '127.0.0.1:7420' } });

  it('quotas devolve o plano do Claude; a cota do Antigravity não entra no lugar dele', async () => {
    const resets_at = Math.floor(Date.now() / 1000) + 3600;
    recordPlan({ five_hour: { used_percentage: 30, resets_at } });
    const res = await get('/api/mobile/quotas');
    expect(res.statusCode).toBe(200);
    expect(res.json().limits.filter((l: { source: string }) => l.source === 'Claude Code')).toMatchObject([{ key: 'fiveHour', remaining: 70 }]);
  });

  it('revisão e memória de quem não existe dão 404', async () => {
    expect((await get('/api/mobile/review/nada')).statusCode).toBe(404);
    expect((await get('/api/mobile/memory/nada/nada')).statusCode).toBe(404);
  });
});
