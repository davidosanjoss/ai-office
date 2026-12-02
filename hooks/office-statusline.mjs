#!/usr/bin/env node
// Statusline das sessões abertas pelo escritório. O Claude Code passa aqui, a cada atualização, o
// uso oficial do plano (rate_limits: janela de 5 horas e semana, com a hora de reiniciar); o
// Antigravity CLI (agy) passa a cota dele (quota: um balde por limite, com a fração que resta, e
// plan_tier). Isso vai para o escritório, que mostra no painel de consumo. A linha mostrada é a sua
// statusline, se você tem uma (AI_OFFICE_STATUSLINE, com o mesmo JSON); senão, um resumo curto do plano.
// Nunca atrapalha a sessão: qualquer erro só deixa a linha vazia.

import { spawnSync } from 'node:child_process';

const url = process.env.AI_OFFICE_URL;
const agentId = process.env.AI_OFFICE_AGENT_ID;
const mine = process.env.AI_OFFICE_STATUSLINE;

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', async () => {
  let data = {};
  try {
    data = JSON.parse(input || '{}');
  } catch {}
  const agy = data.product === 'antigravity';
  const limits = data.rate_limits;
  const quota = agy && data.quota && typeof data.quota === 'object' ? data.quota : undefined;
  const body = quota
    ? { agentId, antigravity: { quota, plan_tier: data.plan_tier } }
    : limits && typeof limits === 'object'
      ? { agentId, rate_limits: limits }
      : undefined;
  if (url && body) {
    try {
      await fetch(`${url}/api/plano`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(800),
      });
    } catch {}
  }
  if (mine) {
    const r = spawnSync(mine, { shell: true, input, encoding: 'utf8', timeout: 5000 });
    process.stdout.write(r.stdout ?? '');
    return;
  }
  const pct = (w) => (w && typeof w.used_percentage === 'number' ? `${Math.round(w.used_percentage)}%` : '');
  // No agy, o usado é 1 - a fração que resta (um balde ainda não usado vem com reinício em 1970).
  const left = (b) =>
    b && typeof b.remaining_fraction === 'number' && Date.parse(b.reset_time) > 0 ? `${Math.round((1 - b.remaining_fraction) * 100)}%` : '';
  const parts = agy
    ? [left(quota?.['gemini-5h']) && `5h ${left(quota['gemini-5h'])}`, left(quota?.['gemini-weekly']) && `semana ${left(quota['gemini-weekly'])}`].filter(Boolean)
    : [pct(limits?.five_hour) && `5h ${pct(limits.five_hour)}`, pct(limits?.seven_day) && `semana ${pct(limits.seven_day)}`].filter(Boolean);
  process.stdout.write(parts.length ? `plano: ${parts.join(' · ')}` : '');
});
