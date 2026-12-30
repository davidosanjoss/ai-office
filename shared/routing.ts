// Roteamento multi-provedor baseado no consumo oficial do plano (janela de 5 h e semanal).
// Regra pura (sem I/O), compartilhada entre servidor e testes: decide qual IA tem mais folga
// para cada profissão, aplica revisão cross-model (Tyr) e sobe o token-diet sob pressão de cota.

import { DELEGATE_KINDS, KIND_LABEL, type DelegateKind } from './delegation.ts';
import { PROFESSIONS, type DietLevel, type ProfessionId, maxDiet } from './professions.ts';
import { PLAN_STALE_MS, type PlanUsage, livePlan } from './usage.ts';

/** Acima disso o provedor entra em bloqueio automático (evita estourar rate limit no meio da task). */
export const HARD_CAP_5H_PCT = 90;
export const HARD_CAP_7D_PCT = 95;
/** Pressão de cota: força token-diet 'on' a partir de 70% e 'ultra' a partir de 82%. */
export const DIET_ON_PCT = 70;
export const DIET_ULTRA_PCT = 82;
/** Bônus "use antes de zerar": janela de 5 h prestes a reiniciar com folga sobrando. */
export const EXPIRING_WINDOW_MS = 45 * 60 * 1000;
/** Folga conservadora assumida quando o provedor está instalado mas ainda não reportou medição oficial. */
const UNKNOWN_REMAINING_PCT = 75;

export interface ProviderQuotaInput {
  kind: DelegateKind;
  /** Binário do CLI disponível na máquina. */
  available: boolean;
  /** Limites oficiais mais recentes (statusline do Claude/Antigravity, rollout do Codex). */
  plan?: PlanUsage & { planType?: string };
}

export type QuotaHealth = 'indisponivel' | 'esgotado' | 'alerta' | 'moderado' | 'livre' | 'sem-medicao';

export interface ProviderCandidate {
  kind: DelegateKind;
  available: boolean;
  status: QuotaHealth;
  blocked: boolean;
  blockReason?: string;
  used5h?: number;
  remaining5h?: number;
  resets5hAt?: number;
  used7d?: number;
  remaining7d?: number;
  resets7dAt?: number;
  stale: boolean;
  planType?: string;
  score: number;
  diet: DietLevel;
}

export interface RouteOptions {
  now: number;
  profession?: ProfessionId;
  /** Evita este provedor (usado pelo Tyr para revisão cross-model). */
  excludeProvider?: DelegateKind;
}

export interface RouteDecision {
  chosen?: DelegateKind;
  diet: DietLevel;
  reason: string;
  /** Verdadeiro quando todos os provedores instalados atingiram o teto de cota. */
  allExhausted: boolean;
  /** Próximo reinício de janela entre os provedores bloqueados (ms), quando todos estão esgotados. */
  nextResetAt?: number;
  candidates: ProviderCandidate[];
}

function dietForUsage(maxUsedPct: number | undefined, base: DietLevel): DietLevel {
  if (maxUsedPct === undefined) return base;
  if (maxUsedPct >= DIET_ULTRA_PCT) return maxDiet(base, 'ultra');
  if (maxUsedPct >= DIET_ON_PCT) return maxDiet(base, 'on');
  return base;
}

function healthOf(available: boolean, blocked: boolean, maxUsed: number | undefined): QuotaHealth {
  if (!available) return 'indisponivel';
  if (blocked) return 'esgotado';
  if (maxUsed === undefined) return 'sem-medicao';
  if (maxUsed >= DIET_ON_PCT) return 'alerta';
  if (maxUsed >= 40) return 'moderado';
  return 'livre';
}

/** Avalia todos os provedores para uma profissão e escolhe o melhor respeitando as cotas 5h e 7d. */
export function chooseProvider(inputs: ProviderQuotaInput[], opts: RouteOptions): RouteDecision {
  const prof = opts.profession ? PROFESSIONS[opts.profession] : undefined;
  const baseDiet: DietLevel = prof?.diet ?? 'off';
  const byKind = new Map(inputs.map((i) => [i.kind, i]));

  const candidates: ProviderCandidate[] = DELEGATE_KINDS.map((kind) => {
    const input = byKind.get(kind) ?? { kind, available: false };
    const live = livePlan(input.plan, opts.now);
    const used5h = live?.fiveHour?.usedPct;
    const used7d = live?.sevenDay?.usedPct;
    const remaining5h = used5h !== undefined ? Math.max(0, Math.round((100 - used5h) * 10) / 10) : undefined;
    const remaining7d = used7d !== undefined ? Math.max(0, Math.round((100 - used7d) * 10) / 10) : undefined;
    const stale = !!live && opts.now - live.updatedAt > PLAN_STALE_MS;

    let blocked = !input.available;
    let blockReason = input.available ? undefined : 'CLI não instalado';
    if (input.available && used5h !== undefined && used5h >= HARD_CAP_5H_PCT) {
      blocked = true;
      blockReason = `janela 5h em ${Math.round(used5h)}%`;
    } else if (input.available && used7d !== undefined && used7d >= HARD_CAP_7D_PCT) {
      blocked = true;
      blockReason = `limite semanal em ${Math.round(used7d)}%`;
    }

    const maxUsed =
      used5h !== undefined && used7d !== undefined ? Math.max(used5h, used7d) : used5h ?? used7d;

    let score = -999;
    if (input.available) {
      const r5 = remaining5h ?? UNKNOWN_REMAINING_PCT;
      const r7 = remaining7d ?? UNKNOWN_REMAINING_PCT;
      const w5 = prof?.prioritizeWeekly ? 0.35 : 0.55;
      const w7 = 1 - w5;
      score = r5 * w5 + r7 * w7;

      // Bônus se a janela de 5 h vai reiniciar logo e ainda tem folga (sem comprometer a semana).
      if (live?.fiveHour && live.fiveHour.resetsAt - opts.now <= EXPIRING_WINDOW_MS && r5 > 10 && r7 > 20) {
        score += 8;
      }
      if (stale) score -= 5;

      // Afinidade da profissão.
      if (prof) {
        const idx = prof.affinity.indexOf(kind);
        if (idx === 0) score += 12;
        else if (idx === 1) score += 6;
      }

      // Cross-model: penaliza fortemente o provedor excluído, mantendo-o apenas como último recurso.
      if (opts.excludeProvider === kind) {
        score -= prof?.preferCrossModel ? 45 : 35;
      }
      score = Math.round(score * 10) / 10;
    }

    return {
      kind,
      available: input.available,
      status: healthOf(input.available, blocked, maxUsed),
      blocked,
      ...(blockReason ? { blockReason } : {}),
      ...(used5h !== undefined ? { used5h, remaining5h, resets5hAt: live!.fiveHour!.resetsAt } : {}),
      ...(used7d !== undefined ? { used7d, remaining7d, resets7dAt: live!.sevenDay!.resetsAt } : {}),
      stale,
      ...(input.plan?.planType ? { planType: input.plan.planType } : {}),
      score,
      diet: dietForUsage(maxUsed, baseDiet),
    };
  });

  const installed = candidates.filter((c) => c.available);
  if (!installed.length) {
    return {
      diet: baseDiet,
      reason: 'Nenhum provedor (claude, codex ou antigravity) encontrado no PATH.',
      allExhausted: false,
      candidates,
    };
  }

  const eligible = installed.filter((c) => !c.blocked).sort((a, b) => b.score - a.score);
  if (!eligible.length) {
    const resets = installed
      .flatMap((c) => [
        c.used5h !== undefined && c.used5h >= HARD_CAP_5H_PCT ? c.resets5hAt : undefined,
        c.used7d !== undefined && c.used7d >= HARD_CAP_7D_PCT ? c.resets7dAt : undefined,
      ])
      .filter((t): t is number => typeof t === 'number' && t > opts.now);
    const nextResetAt = resets.length ? Math.min(...resets) : undefined;
    const when = nextResetAt ? ` Próximo reinício em ${formatDuration(nextResetAt - opts.now)}.` : '';
    return {
      diet: 'ultra',
      reason: `Todos os provedores instalados atingiram o limite de segurança de cota.${when}`,
      allExhausted: true,
      ...(nextResetAt ? { nextResetAt } : {}),
      candidates,
    };
  }

  const best = eligible[0];
  const parts: string[] = [];
  if (best.remaining5h !== undefined) parts.push(`5h: ${Math.round(best.remaining5h)}% livre`);
  if (best.remaining7d !== undefined) parts.push(`7d: ${Math.round(best.remaining7d)}% livre`);
  if (!parts.length) parts.push('sem medição oficial ainda');
  if (opts.excludeProvider && best.kind !== opts.excludeProvider) {
    parts.push(`cross-model ≠ ${KIND_LABEL[opts.excludeProvider]}`);
  }
  if (best.diet === 'ultra') parts.push('token-diet ultra');

  return {
    chosen: best.kind,
    diet: best.diet,
    reason: `${KIND_LABEL[best.kind]} escolhido (${parts.join(', ')})`,
    allExhausted: false,
    candidates,
  };
}

export function formatDuration(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min}min`;
  const h = Math.floor(min / 60);
  const rem = min % 60;
  if (h < 24) return rem ? `${h}h${String(rem).padStart(2, '0')}` : `${h}h`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH ? `${d}d ${remH}h` : `${d}d`;
}

/** Painel enxuto de cotas (5h e semanal) + recomendações por profissão para o MCP `cotas`. */
export function formatQuotasReport(inputs: ProviderQuotaInput[], now: number, profession?: ProfessionId, excludeProvider?: DelegateKind): string {
  const base = chooseProvider(inputs, { now, profession, excludeProvider });
  const lines = ['# Cotas dos provedores (5h e semanal)'];
  for (const c of base.candidates) {
    if (!c.available) {
      lines.push(`- ${KIND_LABEL[c.kind]} (${c.kind}): indisponível (CLI não encontrado)`);
      continue;
    }
    const w5 = c.remaining5h !== undefined ? `5h ${Math.round(c.remaining5h)}% livre (reinicia ${formatDuration(c.resets5hAt! - now)})` : '5h sem medição';
    const w7 = c.remaining7d !== undefined ? `7d ${Math.round(c.remaining7d)}% livre (reinicia ${formatDuration(c.resets7dAt! - now)})` : '7d sem medição';
    const flags = [c.status, ...(c.stale ? ['desatualizado'] : []), ...(c.planType ? [c.planType] : [])].join(', ');
    lines.push(`- ${KIND_LABEL[c.kind]} (${c.kind}): ${w5} | ${w7} [${flags}]`);
  }

  if (profession) {
    const p = PROFESSIONS[profession];
    lines.push('', `Recomendação para ${p.codename} (${p.label}): ${base.reason}`);
    return lines.join('\n');
  }

  const picks: ProfessionId[] = ['backend', 'frontend', 'debugger', 'reviewer', 'security', 'qa', 'architect'];
  lines.push('', '## Recomendação por profissão (Asgard)');
  for (const id of picks) {
    const p = PROFESSIONS[id];
    const r = chooseProvider(inputs, { now, profession: id, excludeProvider: id === 'reviewer' ? excludeProvider : undefined });
    const who = r.chosen ? `${r.chosen} (dieta: ${r.diet})` : `bloqueado (${r.reason})`;
    lines.push(`- ${p.codename} (${id}): ${who}`);
  }
  return lines.join('\n');
}
