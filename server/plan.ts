// Uso oficial do plano (Pro, Max, Ultra; Google AI Pro/Ultra): a statusline das sessões do
// escritório entrega os rate_limits do Claude Code e a cota do Antigravity
// (hooks/office-statusline.mjs → POST /api/plano). Guardado no disco para sobreviver ao reinício
// do servidor; vale até cada janela reiniciar. O do Codex vem do rollout (server/usage.ts).

import fs from 'node:fs';
import path from 'node:path';
import { type PlanUsage, parseAgyQuota, parsePlan } from '../shared/usage.ts';
import { DATA_DIR } from './platform.ts';
import { quota } from './quota.ts';

type PlanSource = 'claude' | 'antigravity';
type StoredPlan = PlanUsage & { planType?: string };

const FILES: Record<PlanSource, string> = {
  claude: path.join(DATA_DIR, 'uso', 'plano.json'),
  antigravity: path.join(DATA_DIR, 'uso', 'plano-antigravity.json'),
};
const current = new Map<PlanSource, StoredPlan | undefined>();

export function planUsage(source: PlanSource = 'claude'): StoredPlan | undefined {
  if (!current.has(source)) {
    let plan: StoredPlan | undefined;
    try {
      plan = JSON.parse(fs.readFileSync(FILES[source], 'utf8'));
    } catch {}
    current.set(source, plan);
  }
  return current.get(source);
}

/**
 * Chegou da statusline: guarda (uma janela que não veio desta vez mantém o último número dela).
 * Claude: os rate_limits. Antigravity: o JSON da statusline do agy (quota e plan_tier).
 */
export function recordPlan(raw: unknown, now = Date.now(), source: PlanSource = 'claude'): StoredPlan | undefined {
  const plan: StoredPlan | undefined = source === 'antigravity' ? parseAgyQuota(raw, now) : parsePlan(raw, now);
  if (!plan) return undefined;
  const before = planUsage(source);
  const next: StoredPlan = { fiveHour: plan.fiveHour ?? before?.fiveHour, sevenDay: plan.sevenDay ?? before?.sevenDay, updatedAt: now };
  if (!next.fiveHour) delete next.fiveHour;
  if (!next.sevenDay) delete next.sevenDay;
  const extra = plan.extra ?? before?.extra;
  if (extra?.length) next.extra = extra;
  const planType = plan.planType ?? before?.planType;
  if (planType) next.planType = planType;
  current.set(source, next);
  quota(source === 'claude' ? 'Claude Code' : 'Antigravity', next, now);
  fs.mkdirSync(path.dirname(FILES[source]), { recursive: true });
  fs.writeFileSync(FILES[source], JSON.stringify(next));
  return next;
}

/** Só para os testes. */
export function resetPlan() {
  current.clear();
  for (const file of Object.values(FILES)) fs.rmSync(file, { force: true });
}
