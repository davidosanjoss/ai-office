import { expect, it } from 'vitest';
import { lastTest } from '../server/mobile.ts';
import { quota } from '../server/quota.ts';

it('só prevê esgotamento com medições recentes da mesma janela', () => {
  const now = 1_800_000_000_000;
  const sample = (at: number, usedPct: number, resetsAt = now + 3600000) =>
    quota('Codex', { updatedAt: at, fiveHour: { resetsAt, usedPct } }, now)[0];
  expect(sample(now - 600000, 60).projected).toBeUndefined();
  expect(sample(now, 80).projected).toBe(now + 600000);
  expect(sample(now, 1, now + 18000000).projected).toBeUndefined();
  expect(sample(now - 3600000, 80).stale).toBe(true);
});

it('associa o resultado ao comando de teste pelo identificador da ferramenta', () => {
  const call = JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'a', arguments: JSON.stringify({ cmd: 'npm test' }) } });
  const output = (id: string) => JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: 'Process exited with code 1' } });
  expect(lastTest([call, output('b')])).toBeUndefined();
  expect(lastTest([call, output('a')])).toEqual({ command: 'npm test', passed: false });
});
