import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { ANTHROPIC_CURRENT_MODELS, DEFAULT_PRICES, WINDOW_MS, costOf, livePlan, parsePlan, formatTokens, formatUsd, parseAgyQuota, parseCodexLimits, parseRecord, planWindows, priceFor, providerSessions, summarize, type UsageRecord } from '../shared/usage.ts';
import { codexLimitsLine } from '../server/codex.ts';
import { claudeRecord, receiveRecords, resetUsage, usageRecords } from '../server/usage.ts';
import { transcriptLine } from './helpers.ts';

const rec = (patch: Partial<UsageRecord>): UsageRecord => ({
  source: 'claude', id: Math.random().toString(36), ts: 0, cwd: '/a', model: 'claude-opus-5-5',
  input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, ...patch,
});

describe('transcript do Claude → registro', () => {
  it('lê modelo, pasta, hora e o uso, separando o cache de 1 h', () => {
    const r = claudeRecord(transcriptLine({ id: 'msg_1', ts: '2026-11-03T14:08:35.755Z', cwd: '/p', input: 2, output: 236, write1h: 27178, read: 26047 }));
    expect(r).toEqual({ source: 'claude', id: 'msg_1', ts: Date.parse('2026-11-03T14:08:35.755Z'), cwd: '/p', model: 'claude-opus-5-5', input: 2, output: 236, cacheWrite5m: 0, cacheWrite1h: 27178, cacheRead: 26047, session: 's1' });
  });

  it('ignora o que não é resposta com uso, e as respostas sintéticas', () => {
    expect(claudeRecord(JSON.stringify({ type: 'user', message: { content: 'oi' } }))).toBeUndefined();
    expect(claudeRecord('{quebrado "usage"')).toBeUndefined();
    const sint = JSON.parse(transcriptLine({ id: 'x', ts: '2026-11-03T00:00:00Z', cwd: '/p' }));
    sint.message.model = '<synthetic>';
    expect(claudeRecord(JSON.stringify(sint))).toBeUndefined();
  });
});

describe('leitura incremental', () => {
  beforeEach(() => resetUsage());

  it('regressão: conserva a troca de modelo do Codex antes do primeiro token após reiniciar', async () => {
    const dir = path.join(process.env.AI_OFFICE_CODEX_DIR!, 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'troca.jsonl');
    const line = (type: string, payload: object) => JSON.stringify({ type, payload, timestamp: '2026-12-26T10:00:00Z' }) + '\n';
    fs.writeFileSync(file, line('session_meta', { id: 'troca', cwd: '/proj' }) + line('turn_context', { model: 'gpt-5.4' }));
    await usageRecords(true);
    fs.appendFileSync(file, line('turn_context', { model: 'gpt-6.2-sol' }));
    await usageRecords(true);
    const index = JSON.parse(fs.readFileSync(path.join(process.env.AI_OFFICE_DATA!, 'uso', 'indice.json'), 'utf8'));
    expect(index.files[file].codex.model).toBe('gpt-6.2-sol');
    resetUsage();
    const tokens = { input_tokens: 100, cached_input_tokens: 70, output_tokens: 10 };
    fs.appendFileSync(file, line('event_msg', { type: 'token_count', info: { total_token_usage: tokens, last_token_usage: tokens } }));
    expect((await usageRecords(true)).find(r => r.session === 'troca')).toMatchObject({ model: 'gpt-6.2-sol', input: 30, cacheRead: 70 });
  });

  it('a mesma resposta em várias linhas conta uma vez; lê só o que foi acrescentado, inclusive a linha que estava pela metade', async () => {
    const dir = path.join(process.env.AI_OFFICE_CLAUDE_DIR!, 'projects', `-inc-${Date.now()}`);
    fs.mkdirSync(path.join(dir, 'sessao', 'subagents'), { recursive: true });
    const file = path.join(dir, 'a.jsonl');
    const l1 = transcriptLine({ id: 'inc_1', ts: '2026-11-03T10:00:00Z', cwd: '/inc', output: 10 });
    // O Claude Code repete a linha da resposta para cada bloco de conteúdo.
    fs.writeFileSync(file, `${l1}\n${l1}\n{"type":"user"}\n`);
    fs.writeFileSync(path.join(dir, 'sessao', 'subagents', 'agent-1.jsonl'), `${transcriptLine({ id: 'inc_sub', ts: '2026-11-03T10:01:00Z', cwd: '/inc', output: 5 })}\n`);
    const mine = async () => (await usageRecords(true)).filter((r) => r.cwd === '/inc');
    expect((await mine()).map((r) => r.id).sort()).toEqual(['inc_1', 'inc_sub']);

    // Acrescenta uma resposta com acento, e a próxima pela metade (ainda sendo escrita).
    const l2 = transcriptLine({ id: 'inc_2', ts: '2026-11-03T10:02:00Z', cwd: '/inc', output: 7 }).replace('"s1"', '"sessão ç"');
    const l3 = transcriptLine({ id: 'inc_3', ts: '2026-11-03T10:03:00Z', cwd: '/inc' });
    fs.appendFileSync(file, `${l2}\n${l3.slice(0, 40)}`);
    expect((await mine()).map((r) => r.id).sort()).toEqual(['inc_1', 'inc_2', 'inc_sub']);
    fs.appendFileSync(file, `${l3.slice(40)}\n`);
    expect((await mine()).map((r) => r.id).sort()).toEqual(['inc_1', 'inc_2', 'inc_3', 'inc_sub']);

    // O índice vai para o disco: depois de reiniciar, não relê nem duplica.
    resetUsage();
    expect((await mine()).length).toBe(4);
  });

  it('outras fontes chegam pela rota (gravadas na pasta de entrada) no mesmo formato', async () => {
    const r = receiveRecords([
      { source: 'Gemini', id: 'g1', ts: '2026-11-03T12:00:00Z', cwd: '/g', model: 'gemini-3-pro', input: 100, output: 50, cacheWrite: 10 },
      { source: 'codex', ts: 1 },
    ]);
    expect(r).toEqual({ accepted: 1, rejected: 1 });
    const g = (await usageRecords(true)).find((x) => x.id === 'g1');
    expect(g).toMatchObject({ source: 'gemini', model: 'gemini-3-pro', input: 100, output: 50, cacheWrite5m: 10 });
  });
});

describe('preços e custo', () => {
  it('acha o preço sem o sufixo de data ou de contexto; modelo desconhecido fica sem preço', () => {
    expect(priceFor('claude-opus-5-5[1m]', DEFAULT_PRICES)).toBe(DEFAULT_PRICES['claude-opus-5-5']);
    expect(priceFor('claude-haiku-4-5-20251001', DEFAULT_PRICES)).toBe(DEFAULT_PRICES['claude-haiku-4-5']);
    expect(priceFor('gpt-x', DEFAULT_PRICES)).toBeUndefined();
  });

  it('equivalente na API: cada tipo de token no seu preço', () => {
    // Opus 5.5: $4 entrada, $20 saída, $8 cache de 1 h, $5 cache de 5 min, $0,20 leitura (por milhão).
    const r = rec({ input: 1e6, output: 1e6, cacheWrite1h: 1e6, cacheWrite5m: 1e6, cacheRead: 1e6 });
    expect(costOf(r, DEFAULT_PRICES['claude-opus-5-5'])).toBeCloseTo(4 + 20 + 8 + 5 + 0.2);
  });

  it('regressão: os modelos atuais da Anthropic têm o preço da tabela (o Sonnet 5.5 lia cache a $0,20, e o Fable 5.2 não tinha preço)', () => {
    const p = (m: string) => DEFAULT_PRICES[m] && [DEFAULT_PRICES[m].input, DEFAULT_PRICES[m].output, DEFAULT_PRICES[m].cacheRead];
    expect(p('claude-fable-5-2')).toEqual([8, 40, 0.2]);
    expect(p('claude-opus-5-5')).toEqual([4, 20, 0.2]);
    expect(p('claude-sonnet-5-5')).toEqual([2, 10, 0.1]);
    expect(p('claude-haiku-5-5')).toEqual([0.1, 0.5, 0.01]);
    for (const m of ANTHROPIC_CURRENT_MODELS) expect(DEFAULT_PRICES[m], m).toBeDefined();
  });

  it('registro de fora inválido é recusado', () => {
    expect(parseRecord({ source: 'tem espaço', id: 'x', ts: 1 })).toBeUndefined();
    expect(parseRecord({ source: 'codex', id: 'x', ts: 'ontem' })).toBeUndefined();
    expect(parseRecord({ source: 'codex', id: 'x', ts: 5, input: -3, output: 'muito' })).toMatchObject({ input: 0, output: 0, model: 'desconhecido' });
  });

  it('formata tokens e dinheiro em português', () => {
    expect([formatTokens(950), formatTokens(12_345), formatTokens(4_500_000), formatTokens(2.1e9)]).toEqual(['950', '12,3 mil', '4,5 mi', '2,1 bi']);
    expect([formatUsd(3.456), formatUsd(1234.4)]).toEqual(['US$ 3,46', 'US$ 1.234']);
  });
});

describe('janela do plano', () => {
  const h = 3600_000;
  it('abre na primeira mensagem depois que a anterior fechou e dura 5 horas', () => {
    expect(planWindows([0, h, 4.9 * h, 5 * h, 7 * h, 20 * h])).toEqual([
      { start: 0, end: WINDOW_MS },
      { start: 5 * h, end: 5 * h + WINDOW_MS },
      { start: 20 * h, end: 20 * h + WINDOW_MS },
    ]);
  });

  it('o resumo traz o consumo de cada projeto na janela aberta e a mediana das anteriores', () => {
    const now = 100 * h;
    const locate = (cwd: string) => ({ key: cwd, label: cwd });
    const records = [
      rec({ ts: now - 50 * h, cwd: '/a', output: 100 }),
      rec({ ts: now - 30 * h, cwd: '/a', output: 300 }),
      rec({ ts: now - 10 * h, cwd: '/a', output: 200 }),
      rec({ ts: now - 2 * h, cwd: '/a', output: 40 }),
      rec({ ts: now - 1 * h, cwd: '/b', output: 60 }),
      rec({ ts: now - 1 * h, cwd: '/b', output: 1000, source: 'gemini', model: 'gemini-x' }),
    ];
    const s = summarize(records, { from: now - 7 * 24 * h, to: now + 1, now, locate, prices: DEFAULT_PRICES });
    // A janela é só do Claude: o Gemini não entra nela.
    expect(s.window).toMatchObject({ start: now - 2 * h, total: 100, typical: 200, previous: 3 });
    expect(s.window!.places.map((p) => [p.place.key, p.tokens.output])).toEqual([['/b', 60], ['/a', 40]]);
    expect(s.sources).toEqual(['claude', 'gemini']);
    expect(s.unpricedTokens).toBe(1000);
    expect(s.places.find((p) => p.place.key === '/b')!.bySource).toEqual({ claude: 60, gemini: 1000 });
    // Sem nada nas últimas 5 horas, não há janela aberta.
    expect(summarize(records, { from: 0, to: now, now: now + 10 * h, locate, prices: DEFAULT_PRICES }).window).toBeUndefined();
  });
});

describe('uso oficial do plano', () => {
  const now = Date.parse('2026-11-11T12:00:00Z');
  const sec = (iso: string) => Date.parse(iso) / 1000;

  it('lê os rate_limits da statusline (resets_at em segundos) e ignora o que não serve', () => {
    expect(parsePlan({ five_hour: { used_percentage: 23.5, resets_at: sec('2026-11-11T15:00:00Z') }, seven_day: { used_percentage: 41.2, resets_at: sec('2026-11-14T10:00:00Z') } }, now)).toEqual({
      fiveHour: { usedPct: 23.5, resetsAt: Date.parse('2026-11-11T15:00:00Z') },
      sevenDay: { usedPct: 41.2, resetsAt: Date.parse('2026-11-14T10:00:00Z') },
      updatedAt: now,
    });
    expect(parsePlan({ seven_day: { used_percentage: 5, resets_at: sec('2026-11-14T10:00:00Z') } }, now)?.fiveHour).toBeUndefined();
    expect(parsePlan({ five_hour: { used_percentage: 'x' } }, now)).toBeUndefined();
    expect(parsePlan(undefined, now)).toBeUndefined();
  });

  it('janela que já reiniciou sai (o número era de antes da virada)', () => {
    const plan = parsePlan({ five_hour: { used_percentage: 90, resets_at: sec('2026-11-11T11:00:00Z') }, seven_day: { used_percentage: 41, resets_at: sec('2026-11-14T10:00:00Z') } }, now - 3600_000)!;
    expect(livePlan(plan, now)).toEqual({ sevenDay: plan.sevenDay, updatedAt: plan.updatedAt });
  });

  it('com o horário oficial, a janela do resumo é exata e substitui a estimada', () => {
    const resets = Date.parse('2026-11-11T14:00:00Z');
    const plan = parsePlan({ five_hour: { used_percentage: 30, resets_at: resets / 1000 } }, now)!;
    const locate = (cwd: string) => ({ key: cwd, label: cwd });
    // Mensagens às 8h40 (estimaria uma janela das 8h40 às 13h40) e às 11h.
    const records = [rec({ ts: Date.parse('2026-11-11T08:40:00Z'), output: 10 }), rec({ ts: Date.parse('2026-11-11T11:00:00Z'), output: 20 })];
    const s = summarize(records, { from: 0, to: now + 1, now, locate, prices: DEFAULT_PRICES, plan });
    expect(s.window).toMatchObject({ start: resets - WINDOW_MS, end: resets, official: true, total: 20 });
    expect(s.plan?.fiveHour?.usedPct).toBe(30);
  });
});

describe('sessão de cada IA', () => {
  const H = 3600_000;
  const now = Date.parse('2026-11-30T15:00:00Z');
  const limitsRaw = (primary: number, secondary: number) => ({
    primary: { used_percent: primary, window_minutes: 300, resets_at: (now + 2 * H) / 1000 },
    secondary: { used_percent: secondary, window_minutes: 10080, resets_at: (now + 72 * H) / 1000 },
    plan_type: 'plus',
  });

  it('lê os limites do Codex (janela de 5 h e semana) e o plano da conta', () => {
    expect(parseCodexLimits(limitsRaw(25, 4), now)).toEqual({
      fiveHour: { usedPct: 25, resetsAt: now + 2 * H },
      sevenDay: { usedPct: 4, resetsAt: now + 72 * H },
      planType: 'plus',
      updatedAt: now,
    });
    expect(parseCodexLimits({ primary: null, secondary: null }, now)).toBeUndefined();
    const line = JSON.stringify({ timestamp: new Date(now).toISOString(), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: limitsRaw(10, 1) } });
    expect(codexLimitsLine(line)?.fiveHour?.usedPct).toBe(10);
    expect(codexLimitsLine('{"type":"event_msg"}')).toBeUndefined();
  });

  it('cada IA com a sua janela e os seus limites, sem misturar', () => {
    const recs = [
      rec({ source: 'claude', ts: now - 1 * H, input: 100, output: 10 }),
      rec({ source: 'claude', ts: now - 9 * H, input: 999 }),
      rec({ source: 'codex', model: 'gpt-6.2-sol', ts: now - 2 * H, input: 50 }),
      // Antes da janela oficial do Codex (que começou 3 h atrás): fica de fora.
      rec({ source: 'codex', model: 'gpt-6.2-sol', ts: now - 4 * H, input: 7000 }),
      rec({ source: 'antigravity', model: 'gemini-4-neon', ts: now - 30 * 60_000, input: 30, output: 5 }),
      rec({ source: 'antigravity', model: 'gemini-4-neon', ts: now - 20 * 60_000, input: 20 }),
      // Uma fonte de fora (POST /api/uso) não ganha card.
      rec({ source: 'meu-script', ts: now - H, input: 1 }),
    ];
    const codexPlan = parseCodexLimits(limitsRaw(25, 4), now - 10 * 60_000);
    const s = summarize(recs, { from: now - 24 * H, to: now + 1, now, locate: (cwd) => ({ key: cwd, label: cwd }), prices: DEFAULT_PRICES, codexPlan });
    const by = Object.fromEntries((s.providers ?? []).map((p) => [p.source, p]));
    expect(Object.keys(by)).toEqual(['claude', 'codex', 'antigravity']);
    // Claude sem número oficial: a janela estimada começa na primeira resposta depois da anterior fechar.
    expect(by.claude.window).toMatchObject({ start: now - H, official: false, responses: 1 });
    expect(by.claude.plan).toBeUndefined();
    expect(by.codex.window).toMatchObject({ start: now - 3 * H, end: now + 2 * H, official: true, responses: 1, tokens: { input: 50 } });
    expect(by.codex.plan).toMatchObject({ fiveHour: { usedPct: 25 }, sevenDay: { usedPct: 4 }, planType: 'plus' });
    expect(by.antigravity.window).toMatchObject({ official: false, responses: 2, tokens: { input: 50, output: 5 } });
  });

  // O JSON que o agy 1.5 passa à statusline (os baldes "3p" ainda não usados vêm com reinício em 1970).
  const agyStatus = (gemini5h: number, weekly: number, thirdParty?: number) => ({
    product: 'antigravity',
    plan_tier: 'Google AI Pro',
    quota: {
      '3p-5h': thirdParty === undefined ? { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 } : { remaining_fraction: thirdParty, reset_time: new Date(now + H).toISOString(), reset_in_seconds: 3600 },
      '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
      'gemini-5h': { remaining_fraction: gemini5h, reset_time: new Date(now + 4 * H).toISOString(), reset_in_seconds: 4 * 3600 },
      'gemini-weekly': { remaining_fraction: weekly, reset_time: new Date(now + 100 * H).toISOString(), reset_in_seconds: 100 * 3600 },
    },
  });

  it('lê a cota do Antigravity (fração que resta → % usado) e o plano; balde não usado fica de fora', () => {
    expect(parseAgyQuota(agyStatus(0.9899333, 0.8778347), now)).toEqual({
      fiveHour: { usedPct: 1, resetsAt: now + 4 * H },
      sevenDay: { usedPct: 12.2, resetsAt: now + 100 * H },
      planType: 'Google AI Pro',
      updatedAt: now,
    });
    expect(parseAgyQuota(agyStatus(0.5, 0.5, 0.25), now)?.extra).toEqual([{ name: 'Outros modelos (5 h)', usedPct: 75, resetsAt: now + H }]);
    // Sem reset_time válido, usa reset_in_seconds.
    expect(parseAgyQuota({ quota: { 'gemini-5h': { remaining_fraction: 0.4, reset_in_seconds: 60 } } }, now)?.fiveHour).toEqual({ usedPct: 60, resetsAt: now + 60_000 });
    expect(parseAgyQuota({ quota: { 'gemini-5h': { remaining_fraction: 2, reset_time: new Date(now + H).toISOString() } } }, now)).toBeUndefined();
    expect(parseAgyQuota({ product: 'antigravity' }, now)).toBeUndefined();
    expect(parseAgyQuota(undefined, now)).toBeUndefined();
  });

  it('com a cota do Antigravity, a sessão dele é a oficial (termina no reinício do gemini-5h)', () => {
    const recs = [
      rec({ source: 'antigravity', model: 'gemini-4-neon', ts: now - 2 * H, input: 30 }),
      // Antes da janela oficial (que começou 1 h atrás): fica de fora.
      rec({ source: 'antigravity', model: 'gemini-4-neon', ts: now - 90 * 60_000, input: 7000 }),
    ];
    const agyPlan = parseAgyQuota(agyStatus(0.7, 0.9, 0.5), now - 60_000);
    const s = summarize(recs, { from: now - 24 * H, to: now + 1, now, locate: (cwd) => ({ key: cwd, label: cwd }), prices: DEFAULT_PRICES, agyPlan });
    const agy = s.providers?.find((p) => p.source === 'antigravity');
    expect(agy?.window).toMatchObject({ start: now - H, end: now + 4 * H, official: true, responses: 0 });
    expect(agy?.plan).toMatchObject({ fiveHour: { usedPct: 30 }, sevenDay: { usedPct: 10 }, planType: 'Google AI Pro', extra: [{ name: 'Outros modelos (5 h)', usedPct: 50 }] });
    // Limite extra que já reiniciou sai.
    expect(livePlan(agyPlan, now + 2 * H)?.extra).toBeUndefined();
  });

  it('IA parada há mais de 30 dias e sem limite valendo não aparece; janela fechada fica sem sessão', () => {
    const old = [rec({ source: 'codex', ts: now - 40 * 24 * H })];
    expect(providerSessions(old, { now, prices: DEFAULT_PRICES, plans: {} })).toEqual([]);
    const closed = providerSessions([rec({ source: 'claude', ts: now - 6 * H })], { now, prices: DEFAULT_PRICES, plans: {} });
    expect(closed).toEqual([{ source: 'claude', lastAt: now - 6 * H }]);
    // Limite que já reiniciou não vale mais.
    expect(providerSessions([], { now, prices: DEFAULT_PRICES, plans: { codex: parseCodexLimits({ primary: { used_percent: 90, window_minutes: 300, resets_at: (now - H) / 1000 } }, now - 6 * H) } })).toEqual([]);
  });

  it('agrupa consumo por profissão (Asgard) no formato "deus . profissão" com modelos gastos por cada uma', () => {
    const recs = [
      rec({ source: 'codex', model: 'gpt-6.2-sol', session: 's-sindri', ts: now - H, input: 3000, output: 1000 }),
      rec({ source: 'claude', model: 'claude-opus-5-5', session: 's-sindri-2', ts: now - 30 * 60_000, input: 1000, output: 500 }),
      rec({ source: 'antigravity', model: 'gemini-4-neon', session: 's-freya', ts: now - 20 * 60_000, input: 2000, output: 500 }),
      rec({ source: 'claude', model: 'claude-sonnet-5-5', session: 's-livre', ts: now - 10 * 60_000, input: 400, output: 100 }),
    ];
    const map: Record<string, 'backend' | 'frontend'> = { 's-sindri': 'backend', 's-sindri-2': 'backend', 's-freya': 'frontend' };
    const s = summarize(recs, {
      from: now - 24 * H,
      to: now + 1,
      now,
      locate: (cwd) => ({ key: cwd, label: cwd }),
      prices: DEFAULT_PRICES,
      professionOf: (r) => (r.session ? map[r.session] : undefined),
    });
    expect(s.byProfession?.map((p) => [p.profession, p.label, p.responses])).toEqual([
      ['backend', 'Sindri . Engenheiro Backend / Core', 2],
      ['frontend', 'Freya . Engenheiro Frontend / UI', 1],
      ['livre', 'Livre . Agente independente', 1],
    ]);
    expect(s.byProfession?.[0].byModel).toEqual({ 'gpt-6.2-sol': 4000, 'claude-opus-5-5': 1500 });
    // Sessão aberta de cada IA também carrega os tokens por modelo.
    expect(s.providers?.find((p) => p.source === 'codex')?.window?.byModel).toEqual({ 'gpt-6.2-sol': 4000 });
  });
});
