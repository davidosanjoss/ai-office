import { describe, expect, it } from 'vitest';
import {
  DIET_ON_PCT,
  DIET_ULTRA_PCT,
  EXPIRING_WINDOW_MS,
  HARD_CAP_5H_PCT,
  HARD_CAP_7D_PCT,
  type ProviderQuotaInput,
  chooseProvider,
  formatDuration,
  formatQuotasReport,
} from '../shared/routing.ts';
import { PLAN_STALE_MS } from '../shared/usage.ts';

const NOW = Date.parse('2026-12-29T20:00:00Z');
const H = 3600_000;
const D = 24 * H;

function mkPlan(used5h: number, used7d: number, opts: { reset5hIn?: number; reset7dIn?: number; updatedAgo?: number; planType?: string } = {}) {
  return {
    fiveHour: { usedPct: used5h, resetsAt: NOW + (opts.reset5hIn ?? 3 * H) },
    sevenDay: { usedPct: used7d, resetsAt: NOW + (opts.reset7dIn ?? 4 * D) },
    updatedAt: NOW - (opts.updatedAgo ?? 60_000),
    ...(opts.planType ? { planType: opts.planType } : {}),
  };
}

describe('roteamento multi-provedor por cota (5h e semanal)', () => {
  it('usa afinidade da profissão quando as cotas estão empatadas', () => {
    const equal: ProviderQuotaInput[] = [
      { kind: 'claude', available: true, plan: mkPlan(20, 20) },
      { kind: 'codex', available: true, plan: mkPlan(20, 20) },
      { kind: 'antigravity', available: true, plan: mkPlan(20, 20) },
    ];
    expect(chooseProvider(equal, { now: NOW, profession: 'backend' }).chosen).toBe('codex');
    expect(chooseProvider(equal, { now: NOW, profession: 'frontend' }).chosen).toBe('antigravity');
    expect(chooseProvider(equal, { now: NOW, profession: 'debugger' }).chosen).toBe('claude');
  });

  it('desvia automaticamente de provedor acima do hard cap de 5h ou semanal', () => {
    const providers: ProviderQuotaInput[] = [
      { kind: 'codex', available: true, plan: mkPlan(HARD_CAP_5H_PCT, 30) },
      { kind: 'claude', available: true, plan: mkPlan(25, HARD_CAP_7D_PCT) },
      { kind: 'antigravity', available: true, plan: mkPlan(30, 40) },
    ];
    const res = chooseProvider(providers, { now: NOW, profession: 'backend' });
    expect(res.chosen).toBe('antigravity');
    expect(res.allExhausted).toBe(false);
    expect(res.candidates.find((c) => c.kind === 'codex')?.blocked).toBe(true);
    expect(res.candidates.find((c) => c.kind === 'claude')?.blocked).toBe(true);
  });

  it('quando todos os provedores instalados estão esgotados, bloqueia e informa o próximo reinício', () => {
    const providers: ProviderQuotaInput[] = [
      { kind: 'claude', available: true, plan: mkPlan(96, 50, { reset5hIn: 90 * 60_000 }) },
      { kind: 'codex', available: true, plan: mkPlan(92, 60, { reset5hIn: 25 * 60_000 }) },
      { kind: 'antigravity', available: false },
    ];
    const res = chooseProvider(providers, { now: NOW, profession: 'backend' });
    expect(res.chosen).toBeUndefined();
    expect(res.allExhausted).toBe(true);
    expect(res.nextResetAt).toBe(NOW + 25 * 60_000);
    expect(res.reason).toContain('25min');
  });

  it('revisão cross-model (Tyr) escolhe um provedor diferente de quem implementou', () => {
    const providers: ProviderQuotaInput[] = [
      { kind: 'claude', available: true, plan: mkPlan(10, 10) },
      { kind: 'codex', available: true, plan: mkPlan(20, 20) },
      { kind: 'antigravity', available: true, plan: mkPlan(30, 30) },
    ];
    const res = chooseProvider(providers, { now: NOW, profession: 'reviewer', excludeProvider: 'claude' });
    expect(res.chosen).toBe('codex');
    expect(res.reason).toContain('cross-model');

    // Se só o provedor excluído estiver instalado, ainda permite fallback em vez de travar.
    const onlyOne: ProviderQuotaInput[] = [{ kind: 'claude', available: true, plan: mkPlan(10, 10) }];
    expect(chooseProvider(onlyOne, { now: NOW, profession: 'reviewer', excludeProvider: 'claude' }).chosen).toBe('claude');
  });

  it('auditoria de segurança (Heimdall) protege mais a cota semanal (7d) do que a janela de 5h', () => {
    const providers: ProviderQuotaInput[] = [
      // Claude tem afinidade maior e boa janela 5h, mas semanal apertada.
      { kind: 'claude', available: true, plan: mkPlan(10, 88) },
      // Codex tem 5h mais usada, mas semanal bem folgada.
      { kind: 'codex', available: true, plan: mkPlan(45, 15) },
      { kind: 'antigravity', available: false },
    ];
    expect(chooseProvider(providers, { now: NOW, profession: 'security' }).chosen).toBe('codex');
  });

  it('sobe token-diet para on (>=70%) e ultra (>=82%) sob pressão de cota', () => {
    const pressureOn: ProviderQuotaInput[] = [{ kind: 'claude', available: true, plan: mkPlan(DIET_ON_PCT, 20) }];
    expect(chooseProvider(pressureOn, { now: NOW }).diet).toBe('on');

    const pressureUltra: ProviderQuotaInput[] = [{ kind: 'claude', available: true, plan: mkPlan(20, DIET_ULTRA_PCT) }];
    const r = chooseProvider(pressureUltra, { now: NOW, profession: 'backend' });
    expect(r.diet).toBe('ultra');
    expect(r.reason).toContain('token-diet ultra');
  });

  it('dá bônus para janela de 5h prestes a reiniciar com folga e penaliza medição antiga', () => {
    const providers: ProviderQuotaInput[] = [
      { kind: 'claude', available: true, plan: mkPlan(30, 30, { reset5hIn: 3 * H }) },
      { kind: 'codex', available: true, plan: mkPlan(32, 30, { reset5hIn: EXPIRING_WINDOW_MS - 5 * 60_000 }) },
      { kind: 'antigravity', available: true, plan: mkPlan(28, 30, { updatedAgo: PLAN_STALE_MS + 60_000 }) },
    ];
    const res = chooseProvider(providers, { now: NOW });
    expect(res.chosen).toBe('codex');
    expect(res.candidates.find((c) => c.kind === 'antigravity')?.stale).toBe(true);
  });

  it('gera relatório compacto de cotas com recomendações Asgard', () => {
    const providers: ProviderQuotaInput[] = [
      { kind: 'claude', available: true, plan: mkPlan(25, 40, { planType: 'Max' }) },
      { kind: 'codex', available: true, plan: mkPlan(50, 20, { planType: 'Pro' }) },
      { kind: 'antigravity', available: false },
    ];
    const full = formatQuotasReport(providers, NOW);
    expect(full).toContain('Claude Code (claude): 5h 75% livre');
    expect(full).toContain('Codex (codex): 5h 50% livre');
    expect(full).toContain('Antigravity (Gemini) (antigravity): indisponível');
    expect(full).toContain('- Sindri (backend):');
    expect(full).toContain('- Tyr (reviewer):');
    expect(full.length).toBeLessThan(1200);

    const focused = formatQuotasReport(providers, NOW, 'reviewer', 'claude');
    expect(focused).toContain('Recomendação para Tyr');
    expect(focused).toContain('Codex escolhido');
    expect(formatDuration(95 * 60_000)).toBe('1h35');
    expect(formatDuration(50 * H)).toBe('2d 2h');
  });
});
