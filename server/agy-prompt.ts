// Permissões do Antigravity respondidas pelo escritório. O `agy` não tem um hook de "vou pedir
// permissão": o PreToolUse roda antes de todo comando, e responder "allow" nele não pula a
// pergunta. Então o hook só conta qual é o comando exato, e o pedido nasce quando a pergunta
// aparece de verdade na tela do terminal. A resposta é a tecla da opção (que vale em qualquer
// posição do menu, sem Enter), e só se a mesma pergunta ainda estiver na tela.

import headless from '@xterm/headless';
import type { RequestAnswer } from '../shared/permissions.ts';
import { dropRequest, hasRequest, openRequest } from './permissions.ts';
import { store } from './store.ts';

const KEY_ALLOW = '1';
const KEY_DENY = '4';
/** Junta os pedaços de um mesmo desenho da tela antes de olhar. */
const SETTLE_MS = 120;
/** A pergunta continuou na tela depois da resposta: o cartão volta. */
const RETRY_MS = 3000;

interface Command {
  callId: string;
  command: string;
  cwd?: string;
}

interface Watch {
  term: InstanceType<typeof headless.Terminal>;
  write: (data: string) => void;
  /** Pedaços que o emulador ainda não desenhou. */
  drawing: number;
  timer?: NodeJS.Timeout;
  /** A pergunta que está na tela, e o que já foi feito com ela. */
  shown?: { key: string; requestId?: string; handled: boolean; denied?: boolean };
}

const watches = new Map<string, Watch>();
const commands = new Map<string, Command[]>();

/** O texto da pergunta que está na tela, ou undefined. `lines` é a parte visível do terminal. */
export function promptOnScreen(lines: string[]): string | undefined {
  const last = lines.findLastIndex((l) => /^\s*Run this command\?\s*$/.test(l));
  if (last < 0) return undefined;
  const menu = lines.slice(last + 1).filter((l) => l.trim());
  // As teclas só valem para este menu: sem a primeira e a quarta opção conhecidas, não é ele.
  if (!/^[>\s]*1\. Yes, run command\s*$/.test(menu[0] ?? '') || !menu.some((l) => /^[>\s]*4\. No, cancel\s*$/.test(l))) return undefined;
  const first = lines.slice(0, last).findLastIndex((l) => /^\s*Requesting permission for:\s*$/.test(l));
  if (first < 0) return undefined;
  return lines.slice(first + 1, last).join('\n').trim() || undefined;
}

/** A tela quebra as linhas e corta comandos longos com "...": compara sem espaços. */
export function sameCommand(shown: string, command: string): boolean {
  const squash = (s: string) => s.replace(/\s+/g, '');
  const a = squash(shown);
  const b = squash(command);
  if (!a || !b) return false;
  if (a === b) return true;
  const cut = /^(.{20,}?)(?:\.{3}|…)$/s.exec(a);
  return !!cut && b.startsWith(cut[1]);
}

/** Começa a acompanhar a tela de um agente. */
export function watchAgy(id: string, cols: number, rows: number, write: (data: string) => void) {
  forgetAgy(id);
  watches.set(id, { term: new headless.Terminal({ cols, rows, scrollback: 0, allowProposedApi: true }), write, drawing: 0 });
}

export function feedAgy(id: string, data: string) {
  const w = watches.get(id);
  if (!w) return;
  w.drawing++;
  w.term.write(data, () => {
    w.drawing--;
    clearTimeout(w.timer);
    w.timer = setTimeout(() => look(id), SETTLE_MS);
  });
}

export function resizeAgy(id: string, cols: number, rows: number) {
  watches.get(id)?.term.resize(cols, rows);
}

export function forgetAgy(id: string) {
  const w = watches.get(id);
  if (w) {
    clearTimeout(w.timer);
    w.term.dispose();
  }
  watches.delete(id);
  commands.delete(id);
}

/** O PreToolUse contou um comando que vai rodar (com ou sem pergunta). */
export function agyCommand(id: string, callId: string, input: Record<string, unknown>) {
  const command = typeof input.CommandLine === 'string' ? input.CommandLine : '';
  if (!command) return;
  const cwd = typeof input.Cwd === 'string' && input.Cwd ? { cwd: input.Cwd } : {};
  commands.set(id, [...(commands.get(id) ?? []).filter((c) => c.callId !== callId), { callId, command, ...cwd }].slice(-20));
  look(id);
}

/** Esse comando já rodou. Sem callId, a vez do agente acabou e nenhum espera mais. */
export function agyCommandDone(id: string, callId?: string) {
  if (callId === undefined) commands.delete(id);
  else commands.set(id, (commands.get(id) ?? []).filter((c) => c.callId !== callId));
}

function screen(w: Watch): string[] {
  const b = w.term.buffer.active;
  return Array.from({ length: w.term.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true) ?? '');
}

function look(id: string) {
  const w = watches.get(id);
  if (!w) return;
  const shown = promptOnScreen(screen(w));
  if (!shown) {
    const before = w.shown;
    w.shown = undefined;
    if (!before) return;
    if (before.requestId) dropRequest(before.requestId);
    // Negado, o Antigravity termina a vez sem disparar o Stop. Respondido no terminal, não dá para
    // saber o que foi: segue trabalhando até o próximo evento.
    if (before.denied) store.patchAgent(id, { status: 'done', activity: 'Parou: você negou o comando', attentionAt: undefined });
    else if (store.agents.get(id)?.status === 'waiting') store.patchAgent(id, { status: 'working', activity: 'Continuando…', attentionAt: undefined });
    return;
  }
  const match = (commands.get(id) ?? []).filter((c) => sameCommand(shown, c.command)).at(-1);
  const key = match ? match.callId : `?${shown}`;
  if (w.shown?.key === key) {
    // Outro evento do agente (um ajudante, por exemplo) tirou o cartão, mas a pergunta continua lá.
    if (w.shown.handled || (w.shown.requestId && hasRequest(w.shown.requestId))) return;
  } else if (w.shown?.requestId) dropRequest(w.shown.requestId);
  w.shown = { key, handled: false };
  const req = match && openRequest(id, { tool_name: 'run_command', tool_input: { command: match.command, ...(match.cwd ? { cwd: match.cwd } : {}) } }, (answer) => reply(id, key, match, answer), () => {
    if (w.shown?.key === key) w.shown.handled = true;
  });
  if (req) w.shown.requestId = req.id;
  else {
    // Sem o comando exato não dá para aprovar de longe, mas o agente está esperando você.
    w.shown.handled = true;
    store.patchAgent(id, { status: 'waiting', activity: 'Aguardando aprovação no terminal', attentionAt: Date.now() });
  }
}

/** Digita a resposta. false = a tela já não mostra essa pergunta. */
function reply(id: string, key: string, c: Command, answer: RequestAnswer): boolean {
  const w = watches.get(id);
  if (!w || w.drawing > 0 || w.shown?.key !== key) return false;
  const shown = promptOnScreen(screen(w));
  if (!shown || !sameCommand(shown, c.command)) return false;
  w.shown.handled = true;
  w.shown.denied = answer.behavior === 'deny';
  w.write(answer.behavior === 'allow' ? KEY_ALLOW : KEY_DENY);
  setTimeout(() => {
    if (watches.get(id) !== w || w.shown?.key !== key) return;
    w.shown.handled = false;
    w.shown.denied = false;
    look(id);
  }, RETRY_MS).unref();
  return true;
}
