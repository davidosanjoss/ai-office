import { livePlan, PLAN_STALE_MS, type PlanUsage } from '../shared/usage.ts';

// Só projetamos a partir de duas medições oficiais da mesma janela.
const samples = new Map<string, { at: number; used: number; reset: number }[]>();

export function quota(source: string, raw: PlanUsage | undefined, now: number) {
  const plan = livePlan(raw, now);
  if (!plan) return [];
  return (['fiveHour', 'sevenDay'] as const).flatMap(key => {
    const limit = plan[key];
    if (!limit) return [];
    const id = source + key;
    const history = (samples.get(id) ?? []).filter(s => s.reset === limit.resetsAt && s.at >= plan.updatedAt - 3600000);
    const last = history.at(-1);
    if (!last || plan.updatedAt > last.at) {
      if (last && last.used > limit.usedPct) history.length = 0;
      history.push({ at: plan.updatedAt, used: limit.usedPct, reset: limit.resetsAt });
      samples.set(id, history.slice(-120));
    }
    const first = history[0];
    const elapsed = plan.updatedAt - first.at;
    const delta = limit.usedPct - first.used;
    const stale = now - plan.updatedAt > PLAN_STALE_MS;
    const projected = !stale && elapsed >= 60000 && delta > 0 && limit.usedPct < 100
      ? plan.updatedAt + elapsed * (100 - limit.usedPct) / delta : undefined;
    return [{ source, key, remaining: 100 - limit.usedPct, reset: limit.resetsAt, updated: plan.updatedAt, stale,
      projected: projected && projected < limit.resetsAt ? projected : undefined,
      sufficient: projected !== undefined && projected >= limit.resetsAt }];
  });
}
