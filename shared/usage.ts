// Consumo de tokens: o registro único que toda fonte (Claude, Codex, Gemini, um script seu)
// produz, os preços para o "equivalente na API" e o resumo que o painel mostra. Usado pelo
// servidor (que lê as fontes e resume) e pela interface (tipos e formatação).

import { FREE_PROFESSION_LABEL, type ProfessionId, professionDisplay } from './professions.ts';

/** Uma resposta de um modelo: quanto ela gastou, onde (pasta) e quando. */
export interface UsageRecord {
  /** De onde veio: 'claude', 'codex', 'gemini'... (letras minúsculas, números e hífen). */
  source: string;
  /** Identificador único da resposta na fonte: a mesma resposta lida duas vezes conta uma. */
  id: string;
  /** Quando (ms desde 1970). */
  ts: number;
  /** Pasta em que o agente trabalhava: é por ela que o consumo vai para a sala e o projeto. */
  cwd: string;
  model: string;
  input: number;
  output: number;
  /** Tokens gravados no cache (5 min e 1 h custam diferente). */
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  /** Sessão (Claude Code): liga o consumo a cada agente do escritório. */
  session?: string;
}

export interface Tokens {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/** Preço em USD por milhão de tokens. */
export interface Price {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
}

/** Escrita de cache pela regra padrão: 1,25× a entrada (5 min) e 2× (1 h). */
const priced = (input: number, output: number, cacheRead: number): Price => ({ input, output, cacheWrite5m: input * 1.25, cacheWrite1h: input * 2, cacheRead });

/** Os campos de escrita de 5 min e 1 h correspondem ao cache da Anthropic. */
const flatCachePrice = (input: number, output: number, cacheRead: number): Price => ({ input, output, cacheRead, cacheWrite5m: 0, cacheWrite1h: 0 });

/** Tarifas Standard para contexto curto em USD por milhão de tokens. */
export const OPENAI_STANDARD_PRICES: Record<string, Price> = {
  'gpt-6.2-astra': flatCachePrice(8, 40, 0.4),
  'gpt-6.2-sol': flatCachePrice(2, 10, 0.1),
  'gpt-6.1-sol': flatCachePrice(2, 10, 0.1),
  'gpt-6.1-terra': flatCachePrice(1, 5, 0.05),
  'gpt-6-astra': flatCachePrice(10, 50, 1),
  'gpt-6-luna': flatCachePrice(0.1, 0.5, 0.01),
  'gpt-5.5': flatCachePrice(5, 30, 0.5),
  'gpt-5.4': flatCachePrice(2.5, 15, 0.25),
  'gpt-5.4-mini': flatCachePrice(0.75, 4.5, 0.075),
  'gpt-5.3-codex': flatCachePrice(1.75, 14, 0.175),
};

/**
 * Tarifas Standard da API do Google / Gemini (USD por milhão de tokens, contexto até 200k).
 * Modelos do Antigravity com sufixo de esforço (-low, -medium, -high, -xhigh, -max) herdam o
 * preço base automaticamente pelo `priceFor()`.
 */
export const GOOGLE_STANDARD_PRICES: Record<string, Price> = {
  'gemini-4-carbon': flatCachePrice(4, 20, 0.2),
  'gemini-4-argon': flatCachePrice(4, 20, 0.2),
  'gemini-4-neon': flatCachePrice(3, 15, 0.15),
  'gemini-4-hydrogen': flatCachePrice(1.5, 7.5, 0.075),
  'gemini-pro-orchestrator-neon': flatCachePrice(3, 15, 0.15),
  'gemini-pro-orchestrator': flatCachePrice(4, 20, 0.2),
  'gemini-pro-orchestrator-argon': flatCachePrice(4, 20, 0.2),
  'gemini-pro-orchestrator-g1-pro': flatCachePrice(4, 20, 0.2),
  'gemini-3.8-flash': flatCachePrice(0.75, 3.75, 0.075),
  'gemini-3.1-pro-preview': flatCachePrice(2, 12, 0.2),
  'gemini-3-flash-preview': flatCachePrice(0.5, 3, 0.05),
};

/** Modelos atuais da Anthropic: aparecem na tabela de preços do consumo mesmo antes de serem usados. */
export const ANTHROPIC_CURRENT_MODELS = ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'];

/**
 * Preços da API da Anthropic (tabela de 2026-12-28). O Haiku 5.5 não tem leitura de cache
 * publicada nela: 0,1× a entrada, como nos outros. Você edita os seus no painel (ficam em
 * ~/.ai-office/uso/precos.json) e acrescenta os de outras fontes (GPT, Gemini...).
 */
export const DEFAULT_PRICES: Record<string, Price> = {
  ...OPENAI_STANDARD_PRICES,
  ...GOOGLE_STANDARD_PRICES,
  'claude-fable-5-2': priced(8, 40, 0.2),
  'claude-fable-5-1': priced(10, 50, 0.25),
  'claude-fable-5': priced(10, 50, 1),
  'claude-opus-5-6': priced(4, 20, 0.2),
  'claude-opus-5-5': priced(4, 20, 0.2),
  'claude-opus-5': priced(5, 25, 0.5),
  'claude-opus-4-8': priced(5, 25, 0.5),
  'claude-opus-4-7': priced(5, 25, 0.5),
  'claude-opus-4-6': priced(5, 25, 0.5),
  'claude-sonnet-5-6': priced(2, 10, 0.1),
  'claude-sonnet-5-5': priced(2, 10, 0.1),
  'claude-sonnet-5': priced(2, 10, 0.2),
  'claude-sonnet-4-6': priced(3, 15, 0.3),
  'claude-haiku-5-5': priced(0.1, 0.5, 0.01),
  'claude-haiku-4-5': priced(1, 5, 0.1),
};

/** Preço de um modelo: o nome exato, ou sem o sufixo de data, contexto ou esforço ("-20251001", "[1m]", "-high"). */
export function priceFor(model: string, prices: Record<string, Price>): Price | undefined {
  if (prices[model]) return prices[model];
  const base = model
    .replace(/\[[^\]]*\]$/, '')
    .replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '')
    .replace(/-(?:low|medium|high|xhigh|max)$/i, '');
  return prices[base];
}

/** Equivalente na API, em USD. */
export function costOf(r: UsageRecord, p: Price): number {
  return (r.input * p.input + r.output * p.output + r.cacheWrite5m * p.cacheWrite5m + r.cacheWrite1h * p.cacheWrite1h + r.cacheRead * p.cacheRead) / 1e6;
}

export const tokensOf = (r: UsageRecord): Tokens => ({ input: r.input, output: r.output, cacheWrite: r.cacheWrite5m + r.cacheWrite1h, cacheRead: r.cacheRead });
export const totalTokens = (t: Tokens) => t.input + t.output + t.cacheWrite + t.cacheRead;
const zero = (): Tokens => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
const add = (a: Tokens, b: Tokens) => {
  a.input += b.input;
  a.output += b.output;
  a.cacheWrite += b.cacheWrite;
  a.cacheRead += b.cacheRead;
};

/** Confere um registro que veio de fora (rota ou pasta de entrada). */
export function parseRecord(raw: unknown): UsageRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
  const source = typeof r.source === 'string' ? r.source.trim().toLowerCase() : '';
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  const ts = typeof r.ts === 'number' ? r.ts : typeof r.ts === 'string' ? Date.parse(r.ts) : NaN;
  if (!/^[a-z0-9-]{1,32}$/.test(source) || !id || id.length > 200 || !Number.isFinite(ts)) return undefined;
  return {
    source,
    id,
    ts,
    cwd: typeof r.cwd === 'string' ? r.cwd : '',
    model: typeof r.model === 'string' && r.model.trim() ? r.model.trim().slice(0, 100) : 'desconhecido',
    input: n(r.input),
    output: n(r.output),
    // Quem não separa o cache de 5 min e o de 1 h manda só cacheWrite.
    cacheWrite5m: n(r.cacheWrite5m) + n(r.cacheWrite),
    cacheWrite1h: n(r.cacheWrite1h),
    cacheRead: n(r.cacheRead),
  };
}

// ---------- janela do plano ----------

/** A janela de uso do plano do Claude: 5 horas a partir da primeira mensagem depois que a anterior fechou. */
export const WINDOW_MS = 5 * 60 * 60 * 1000;

export interface PlanWindow {
  start: number;
  end: number;
}

/** Janelas do plano a partir dos horários das respostas (as do Claude), em ordem. */
export function planWindows(times: number[]): PlanWindow[] {
  const out: PlanWindow[] = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    const last = out.at(-1);
    if (!last || t >= last.end) out.push({ start: t, end: t + WINDOW_MS });
  }
  return out;
}

// ---------- uso oficial do plano ----------

/** Uma janela do plano como o Claude Code informa: quanto já foi usado e quando reinicia. */
export interface PlanLimit {
  /** De 0 a 100. */
  usedPct: number;
  /** Quando a janela reinicia (ms). */
  resetsAt: number;
}

/** O uso oficial do plano (Pro, Max, Ultra), que a statusline das sessões do escritório entrega. */
export interface PlanUsage {
  fiveHour?: PlanLimit;
  sevenDay?: PlanLimit;
  /** Outros limites do mesmo plano (no Antigravity, os dos modelos de terceiros: Claude, GPT). */
  extra?: (PlanLimit & { name: string })[];
  /** Quando chegou (ms): números de mais de 30 min são mostrados como desatualizados. */
  updatedAt: number;
}

/** Os rate_limits da statusline (resets_at em segundos) no formato do escritório. undefined = nada útil. */
export function parsePlan(raw: unknown, now: number): PlanUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, any>;
  const limit = (w: any): PlanLimit | undefined => {
    const pct = Number(w?.used_percentage);
    const resets = Number(w?.resets_at);
    if (!Number.isFinite(pct) || pct < 0 || pct > 1000 || !Number.isFinite(resets) || resets <= 0) return undefined;
    return { usedPct: Math.min(100, pct), resetsAt: resets * 1000 };
  };
  const fiveHour = limit(r.five_hour);
  const sevenDay = limit(r.seven_day);
  if (!fiveHour && !sevenDay) return undefined;
  return { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}), updatedAt: now };
}

/** Uma janela que já reiniciou não vale mais (o número é de antes da virada). */
export function livePlan(plan: PlanUsage | undefined, now: number): PlanUsage | undefined {
  if (!plan) return undefined;
  const ok = (w?: PlanLimit) => (w && w.resetsAt > now ? w : undefined);
  const fiveHour = ok(plan.fiveHour);
  const sevenDay = ok(plan.sevenDay);
  const extra = plan.extra?.filter((w) => w.resetsAt > now);
  if (!fiveHour && !sevenDay && !extra?.length) return undefined;
  return { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}), ...(extra?.length ? { extra } : {}), updatedAt: plan.updatedAt };
}

/**
 * Os rate_limits que o Codex grava no rollout (evento token_count): a janela curta (5 h) e a da
 * semana, com resets_at em segundos. `planType` é o plano da conta (plus, pro…).
 */
export function parseCodexLimits(raw: unknown, now: number): (PlanUsage & { planType?: string }) | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, any>;
  const out: PlanUsage & { planType?: string } = { updatedAt: now };
  for (const w of [r.primary, r.secondary]) {
    const pct = Number(w?.used_percent);
    const resets = Number(w?.resets_at);
    const minutes = Number(w?.window_minutes);
    if (!Number.isFinite(pct) || pct < 0 || !Number.isFinite(resets) || resets <= 0) continue;
    const limit = { usedPct: Math.min(100, pct), resetsAt: resets * 1000 };
    // A janela de 5 h e a da semana; uma de outro tamanho fica com a mais próxima.
    if (Number.isFinite(minutes) && minutes >= 24 * 60) out.sevenDay = limit;
    else out.fiveHour = limit;
  }
  if (!out.fiveHour && !out.sevenDay) return undefined;
  if (typeof r.plan_type === 'string' && r.plan_type) out.planType = r.plan_type;
  return out;
}

/**
 * A cota que o Antigravity CLI (agy) passa à statusline: `quota` com um balde por limite
 * ("gemini-5h", "gemini-weekly", e "3p-5h", "3p-weekly" para os modelos de terceiros), cada um com
 * `remaining_fraction` (0 a 1) e `reset_time` (ISO), e `plan_tier` ("Google AI Pro"). Um balde
 * ainda não usado vem com reset_time em 1970: fica de fora.
 */
export function parseAgyQuota(raw: unknown, now: number): (PlanUsage & { planType?: string }) | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, any>;
  const q = r.quota;
  if (!q || typeof q !== 'object') return undefined;
  const limit = (b: any): PlanLimit | undefined => {
    const left = Number(b?.remaining_fraction);
    let resets = typeof b?.reset_time === 'string' ? Date.parse(b.reset_time) : NaN;
    if (!(resets > 0)) {
      const secs = Number(b?.reset_in_seconds);
      resets = Number.isFinite(secs) && secs > 0 ? now + secs * 1000 : NaN;
    }
    if (!Number.isFinite(left) || left < 0 || left > 1 || !(resets > 0)) return undefined;
    return { usedPct: Math.round((1 - left) * 1000) / 10, resetsAt: resets };
  };
  const out: PlanUsage & { planType?: string } = { updatedAt: now };
  const fiveHour = limit(q['gemini-5h']);
  const sevenDay = limit(q['gemini-weekly']);
  if (fiveHour) out.fiveHour = fiveHour;
  if (sevenDay) out.sevenDay = sevenDay;
  const extra = [
    ['Outros modelos (5 h)', limit(q['3p-5h'])],
    ['Outros modelos (semana)', limit(q['3p-weekly'])],
  ].flatMap(([name, l]) => (l ? [{ name: name as string, ...(l as PlanLimit) }] : []));
  if (extra.length) out.extra = extra;
  if (!fiveHour && !sevenDay && !extra.length) return undefined;
  if (typeof r.plan_tier === 'string' && r.plan_tier.trim()) out.planType = r.plan_tier.trim().slice(0, 60);
  return out;
}

// ---------- sessão de cada IA ----------

export const PROVIDERS = ['claude', 'codex', 'antigravity'] as const;
export type Provider = (typeof PROVIDERS)[number];
export const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity (Gemini)' };

/** A sessão de uso atual de uma IA: os limites oficiais (quando o CLI informa) e o gasto na janela. */
export interface ProviderSession {
  source: Provider;
  /** Limites oficiais ainda valendo: Claude e Antigravity pela statusline, Codex pelo rollout. */
  plan?: PlanUsage & { planType?: string };
  /** A janela de 5 h aberta: a oficial (pelo reinício informado) ou a estimada pelas respostas. */
  window?: { start: number; end: number; official: boolean; tokens: Tokens; cost: number; responses: number; byModel?: Record<string, number> };
  /** Última resposta desta IA. */
  lastAt?: number;
}

/**
 * Uma linha por IA usada nos últimos 30 dias (ou com limite oficial valendo): Claude, Codex e
 * Antigravity, cada um com a sua janela de 5 h e os seus limites, sem misturar.
 */
export function providerSessions(
  all: UsageRecord[],
  opts: { now: number; prices: Record<string, Price>; plans: Partial<Record<Provider, (PlanUsage & { planType?: string }) | undefined>> },
): ProviderSession[] {
  const { now, prices } = opts;
  const out: ProviderSession[] = [];
  for (const source of PROVIDERS) {
    const recs = all.filter((r) => r.source === source && r.ts <= now);
    const raw = opts.plans[source];
    const live = livePlan(raw, now);
    const plan = live ? { ...live, ...(raw?.planType ? { planType: raw.planType } : {}) } : undefined;
    const lastAt = recs.reduce<number | undefined>((m, r) => (m === undefined || r.ts > m ? r.ts : m), undefined);
    if (!plan && (lastAt === undefined || lastAt < now - 30 * 24 * 3600 * 1000)) continue;
    let win: { start: number; end: number; official: boolean } | undefined;
    if (plan?.fiveHour) win = { start: plan.fiveHour.resetsAt - WINDOW_MS, end: plan.fiveHour.resetsAt, official: true };
    else {
      const w = planWindows(recs.map((r) => r.ts)).at(-1);
      if (w && now < w.end) win = { ...w, official: false };
    }
    const session: ProviderSession = { source, ...(plan ? { plan } : {}), ...(lastAt !== undefined ? { lastAt } : {}) };
    if (win) {
      const tokens = zero();
      let cost = 0;
      let responses = 0;
      const byModel: Record<string, number> = {};
      for (const r of recs) {
        if (r.ts < win.start || r.ts >= win.end) continue;
        const t = tokensOf(r);
        add(tokens, t);
        byModel[r.model] = (byModel[r.model] ?? 0) + totalTokens(t);
        const p = priceFor(r.model, prices);
        if (p) cost += costOf(r, p);
        responses++;
      }
      session.window = { ...win, tokens, cost, responses, ...(Object.keys(byModel).length ? { byModel } : {}) };
    }
    out.push(session);
  }
  return out;
}

/** Números de mais de 30 minutos atrás: podem ter mudado em outra sessão fora do escritório. */
export const PLAN_STALE_MS = 30 * 60 * 1000;

// ---------- resumo para o painel ----------

/** Onde um consumo fica no escritório: sala e projeto, ou fora dele (só a pasta). */
export interface Place {
  key: string;
  label: string;
  roomId?: string;
  projectId?: string;
  floorId?: string;
}

export interface UsageRow {
  place: Place;
  tokens: Tokens;
  cost: number;
  bySource: Record<string, number>;
}

/** Consumo agrupado por profissão Asgard ("nome_do_deus . nome_profissão") ou modo livre. */
export interface ProfessionUsageRow {
  profession: ProfessionId | 'livre';
  label: string;
  tokens: Tokens;
  cost: number;
  byModel: Record<string, number>;
  bySource: Record<string, number>;
  responses: number;
}

export interface UsageSummary {
  from: number;
  to: number;
  sources: string[];
  totals: Tokens & { cost: number };
  /** Tokens de modelos sem preço na tabela (o custo deles fica de fora). */
  unpricedTokens: number;
  byModel: { model: string; source: string; tokens: Tokens; cost?: number }[];
  places: UsageRow[];
  /** Consumo por profissão (deuses Asgard + agentes independentes). */
  byProfession?: ProfessionUsageRow[];
  /** Total de tokens por dia (data local "AAAA-MM-DD") e fonte. */
  daily: { day: string; bySource: Record<string, number> }[];
  /** Uso oficial do plano, quando alguma sessão do escritório já o recebeu. */
  plan?: PlanUsage;
  /** A sessão atual de cada IA (Claude, Codex, Antigravity), separada. */
  providers?: ProviderSession[];
  /** Janela atual do plano do Claude (ausente se não há uma aberta). */
  window?: {
    start: number;
    end: number;
    /** A janela veio do horário oficial de reinício (e não da estimativa pelas mensagens). */
    official?: boolean;
    places: UsageRow[];
    total: number;
    /** Mediana das janelas anteriores (nos últimos 30 dias), para comparar. */
    typical?: number;
    previous: number;
  };
}

export const dayKey = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function rowsFor(records: UsageRecord[], locate: (cwd: string) => Place, prices: Record<string, Price>): UsageRow[] {
  const rows = new Map<string, UsageRow>();
  for (const r of records) {
    const place = locate(r.cwd);
    let row = rows.get(place.key);
    if (!row) rows.set(place.key, (row = { place, tokens: zero(), cost: 0, bySource: {} }));
    const t = tokensOf(r);
    add(row.tokens, t);
    const p = priceFor(r.model, prices);
    if (p) row.cost += costOf(r, p);
    row.bySource[r.source] = (row.bySource[r.source] ?? 0) + totalTokens(t);
  }
  return [...rows.values()].sort((a, b) => totalTokens(b.tokens) - totalTokens(a.tokens));
}

/** Resumo do período [from, to): por lugar, por modelo, por dia e a janela atual do plano. */
export function summarize(
  all: UsageRecord[],
  opts: {
    from: number;
    to: number;
    now: number;
    locate: (cwd: string) => Place;
    prices: Record<string, Price>;
    plan?: PlanUsage;
    /** Limites do Codex, lidos do rollout. */
    codexPlan?: PlanUsage & { planType?: string };
    /** Limites do Antigravity, que a statusline das sessões dele entrega. */
    agyPlan?: PlanUsage & { planType?: string };
    /** Profissão Asgard de cada registro de uso (pela sessão do agente). */
    professionOf?: (r: UsageRecord) => ProfessionId | undefined;
  },
): UsageSummary {
  const { from, to, now, locate, prices } = opts;
  const plan = livePlan(opts.plan, now);
  const recs = all.filter((r) => r.ts >= from && r.ts < to);
  const totals = { ...zero(), cost: 0 };
  let unpricedTokens = 0;
  const models = new Map<string, { model: string; source: string; tokens: Tokens; cost?: number }>();
  const daily = new Map<string, Record<string, number>>();
  const professions = new Map<ProfessionId | 'livre', ProfessionUsageRow>();
  for (const r of recs) {
    const t = tokensOf(r);
    add(totals, t);
    const p = priceFor(r.model, prices);
    const c = p ? costOf(r, p) : undefined;
    if (c === undefined) unpricedTokens += totalTokens(t);
    else totals.cost += c;
    const key = `${r.source}\u0000${r.model}`;
    let m = models.get(key);
    if (!m) models.set(key, (m = { model: r.model, source: r.source, tokens: zero(), cost: p ? 0 : undefined }));
    add(m.tokens, t);
    if (c !== undefined) m.cost = (m.cost ?? 0) + c;
    const day = dayKey(r.ts);
    const d = daily.get(day) ?? {};
    d[r.source] = (d[r.source] ?? 0) + totalTokens(t);
    daily.set(day, d);
    const profKey: ProfessionId | 'livre' = opts.professionOf?.(r) ?? 'livre';
    let pr = professions.get(profKey);
    if (!pr) {
      professions.set(
        profKey,
        (pr = {
          profession: profKey,
          label: profKey === 'livre' ? FREE_PROFESSION_LABEL : professionDisplay(profKey),
          tokens: zero(),
          cost: 0,
          byModel: {},
          bySource: {},
          responses: 0,
        }),
      );
    }
    add(pr.tokens, t);
    if (c !== undefined) pr.cost += c;
    pr.byModel[r.model] = (pr.byModel[r.model] ?? 0) + totalTokens(t);
    pr.bySource[r.source] = (pr.bySource[r.source] ?? 0) + totalTokens(t);
    pr.responses++;
  }
  // Fontes sempre na mesma ordem (a cor segue a fonte): o Claude primeiro, as outras pelo nome.
  const sources = [...new Set(all.map((r) => r.source))].sort((a, b) => (a === 'claude' ? -1 : b === 'claude' ? 1 : a.localeCompare(b)));

  const summary: UsageSummary = {
    from,
    to,
    sources,
    totals,
    unpricedTokens,
    byModel: [...models.values()].sort((a, b) => totalTokens(b.tokens) - totalTokens(a.tokens)),
    places: rowsFor(recs, locate, prices),
    byProfession: [...professions.values()].sort((a, b) => totalTokens(b.tokens) - totalTokens(a.tokens)),
    daily: [...daily].sort(([a], [b]) => a.localeCompare(b)).map(([day, bySource]) => ({ day, bySource })),
    providers: providerSessions(all, { now, prices, plans: { claude: opts.plan, codex: opts.codexPlan, antigravity: opts.agyPlan } }),
  };

  // A janela do plano só faz sentido para o Claude (é o plano dele que tem o limite de 5 horas).
  const claude = all.filter((r) => r.source === 'claude');
  const windows = planWindows(claude.map((r) => r.ts));
  // Com o horário oficial de reinício, a janela é exata: termina nele e começa 5 horas antes.
  const official = plan?.fiveHour ? { start: plan.fiveHour.resetsAt - WINDOW_MS, end: plan.fiveHour.resetsAt } : undefined;
  if (official) {
    // As estimadas que encostam na oficial saem: a oficial manda.
    while (windows.length && windows.at(-1)!.end > official.start) windows.pop();
    windows.push(official);
  }
  if (plan) summary.plan = plan;
  const current = windows.at(-1);
  if (current && now < current.end) {
    const inWin = (w: PlanWindow) => claude.filter((r) => r.ts >= w.start && r.ts < w.end);
    const sum = (rs: UsageRecord[]) => rs.reduce((s, r) => s + totalTokens(tokensOf(r)), 0);
    const recent = windows.slice(0, -1).filter((w) => w.start >= now - 30 * 24 * 3600 * 1000);
    const totalsPrev = recent.map((w) => sum(inWin(w))).sort((a, b) => a - b);
    const mine = inWin(current);
    summary.window = {
      start: current.start,
      end: current.end,
      ...(official ? { official: true } : {}),
      places: rowsFor(mine, locate, prices),
      total: sum(mine),
      typical: totalsPrev.length ? totalsPrev[Math.floor(totalsPrev.length / 2)] : undefined,
      previous: totalsPrev.length,
    };
  }
  return summary;
}

/** "12,3 mil", "4,5 mi": tokens em texto curto. */
export function formatTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1).replace('.', ',')} bi`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace('.', ',')} mi`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace('.', ',')} mil`;
  return String(Math.round(n));
}

export function formatUsd(n: number): string {
  return `US$ ${n < 10 ? n.toFixed(2).replace('.', ',') : Math.round(n).toLocaleString('pt-BR')}`;
}
