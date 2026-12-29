import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agyCommand, agyCommandDone, feedAgy, forgetAgy, promptOnScreen, sameCommand, watchAgy } from '../server/agy-prompt.ts';
import { codexArgs } from '../server/codex.ts';
import { answerRequest, openRequest, pendingRequests, resetRequests, returnRequest, setViewers, waitAnswer } from '../server/permissions.ts';
import { store } from '../server/store.ts';
import type { Agent } from '../shared/types.ts';

const agent = (id: string, kind: Agent['kind']): Agent => ({ id, kind, roomId: 'r1', name: 'João', cwd: '/proj', sessionId: '', status: 'working', activity: '', subagents: 0, createdAt: 1 });
const menu = "\r\n\x1b[1mRun this command?\x1b[m\r\n\x1b[94m> 1. Yes, run command\x1b[K\x1b[m\r\n  2. Yes, and always allow in this conversation for commands that start with 'npm'\r\n  3. Yes, and always allow for commands that start with 'npm' (Persist to settings.json)\r\n  4. No, cancel\r\n\n  ↑/↓ Navigate · tab Amend\r\nesc to cancel";
/** Como o agy 1.x desenha a pergunta. */
const draw = (shown: string) => `\x1b[2J\x1b[H● Ran\r\nCommand\r\n\n\x1b[37;1mRequesting permission for:\x1b[m\x1b[K\r\n\x1b[37m   ${shown.replace(/\n/g, '\r\n')}\x1b[m\r\n${menu}`;
const clear = '\x1b[2J\x1b[H⣾ Running command...';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settle = () => wait(200);

describe('permissão do Antigravity lida na tela', () => {
  let typed: string[];
  beforeEach(() => {
    store.agents.clear();
    resetRequests();
    setViewers(1);
    typed = [];
    store.putAgent(agent('g1', 'antigravity'));
    watchAgy('g1', 80, 32, (d) => typed.push(d));
  });
  afterEach(() => {
    forgetAgy('g1');
    resetRequests();
    setViewers(0);
    vi.useRealTimers();
  });

  it('só reconhece o menu que sabe responder', () => {
    const lines = ['Requesting permission for:', '   npm test', '', 'Run this command?', '> 1. Yes, run command', '  2. Yes, and always', '  3. Yes', '  4. No, cancel'];
    expect(promptOnScreen(lines)).toBe('npm test');
    expect(promptOnScreen(lines.map((l) => l.replace('4. No, cancel', '4. Yes, everything')))).toBeUndefined();
    expect(promptOnScreen(lines.slice(3))).toBeUndefined();
    expect(promptOnScreen(['npm test'])).toBeUndefined();
  });

  it('compara o comando da tela com o do hook: quebras de linha e corte no fim', () => {
    expect(sameCommand('npm\ntest', 'npm test')).toBe(true);
    expect(sameCommand('npm test', 'npm test && rm -rf x')).toBe(false);
    expect(sameCommand('echo aaaaaaaaaaaaaaaaaaaaaaaa...', 'echo aaaaaaaaaaaaaaaaaaaaaaaa bbbb')).toBe(true);
    expect(sameCommand('rm...', 'rm -rf x')).toBe(false);
  });

  it('comando que passa direto não vira pedido; a pergunta na tela vira, com o comando inteiro', async () => {
    agyCommand('g1', 'c1', { CommandLine: 'npm test' });
    feedAgy('g1', clear);
    await settle();
    expect(pendingRequests()).toEqual([]);
    feedAgy('g1', draw('npm test'));
    await settle();
    expect(pendingRequests()).toMatchObject([{ agentId: 'g1', kind: 'permission', toolName: 'run_command', toolInput: { command: 'npm test' }, without: ['reason', 'interrupt'] }]);
    expect(store.agents.get('g1')).toMatchObject({ status: 'waiting', activity: 'Comando: npm test' });
    expect(typed).toEqual([]);
  });

  it('permitir e negar digitam a opção, uma vez só, sem Enter', async () => {
    agyCommand('g1', 'c1', { CommandLine: 'npm test' });
    feedAgy('g1', draw('npm test'));
    await settle();
    const id = pendingRequests()[0].id;
    expect(answerRequest(id, { behavior: 'allow', always: true })).toBe(true);
    expect(answerRequest(id, { behavior: 'allow' })).toBe(false);
    expect(typed).toEqual(['1']);
    // A tela ainda mostra a pergunta por um instante: não vira outro pedido.
    feedAgy('g1', ' ');
    await settle();
    expect(pendingRequests()).toEqual([]);
    feedAgy('g1', clear);
    agyCommandDone('g1', 'c1');
    agyCommand('g1', 'c2', { CommandLine: 'npm test' });
    feedAgy('g1', draw('npm test'));
    await settle();
    expect(answerRequest(pendingRequests()[0].id, { behavior: 'deny', message: 'não' })).toBe(true);
    expect(typed).toEqual(['1', '4']);
    // O agy não dispara o Stop quando o comando é negado: a tela mostra que ele parou.
    feedAgy('g1', clear);
    await settle();
    expect(store.agents.get('g1')).toMatchObject({ status: 'done', activity: 'Parou: você negou o comando' });
  });

  it('respondida no terminal: o pedido some, e uma resposta atrasada não digita nada', async () => {
    agyCommand('g1', 'c1', { CommandLine: 'npm test' });
    feedAgy('g1', draw('npm test'));
    await settle();
    const id = pendingRequests()[0].id;
    feedAgy('g1', clear);
    // Antes de a tela assentar, e depois.
    expect(answerRequest(id, { behavior: 'allow' })).toBe(false);
    await settle();
    expect(pendingRequests()).toEqual([]);
    expect(store.agents.get('g1')).toMatchObject({ status: 'working' });
    expect(answerRequest(id, { behavior: 'allow' })).toBe(false);
    expect(typed).toEqual([]);
  });

  it('a pergunta mudou para outro comando: a resposta do anterior não vale para ele', async () => {
    agyCommand('g1', 'c1', { CommandLine: 'npm test' });
    feedAgy('g1', draw('npm test'));
    await settle();
    const id = pendingRequests()[0].id;
    agyCommand('g1', 'c2', { CommandLine: 'npm publish' });
    feedAgy('g1', draw('npm publish'));
    await wait(30);
    expect(answerRequest(id, { behavior: 'allow' })).toBe(false);
    await settle();
    expect(pendingRequests()).toMatchObject([{ toolInput: { command: 'npm publish' } }]);
    expect(typed).toEqual([]);
  });

  it('sem o comando do hook, ou se ele não bate com a tela, só avisa que espera no terminal', async () => {
    agyCommand('g1', 'c1', { CommandLine: 'npm test' });
    feedAgy('g1', draw('npm run outra-coisa'));
    await settle();
    expect(pendingRequests()).toEqual([]);
    expect(store.agents.get('g1')).toMatchObject({ status: 'waiting', activity: 'Aguardando aprovação no terminal' });
  });

  it('"Responder no terminal" tira o pedido, e ele não volta enquanto a pergunta estiver lá', async () => {
    agyCommand('g1', 'c1', { CommandLine: 'npm test' });
    feedAgy('g1', draw('npm test'));
    await settle();
    returnRequest(pendingRequests()[0].id);
    feedAgy('g1', ' ');
    await settle();
    expect(pendingRequests()).toEqual([]);
  });
});

describe('permissão do Codex pelo mesmo cartão', () => {
  beforeEach(() => {
    store.agents.clear();
    resetRequests();
    store.putAgent(agent('x1', 'codex'));
  });
  afterEach(() => setViewers(0));

  it('a resposta vai sem o que o Codex recusa (regras novas e interrupção)', async () => {
    setViewers(1);
    const payload = { tool_name: 'Bash', tool_input: { command: 'npm publish' }, permission_suggestions: [{ type: 'addRules' }] };
    let req = openRequest('x1', payload)!;
    expect(answerRequest(req.id, { behavior: 'allow', always: true })).toBe(true);
    expect(await waitAnswer(req.id, 10)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    req = openRequest('x1', payload)!;
    answerRequest(req.id, { behavior: 'deny', message: 'agora não', interrupt: true });
    expect(await waitAnswer(req.id, 10)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'agora não' } } });
  });

  it('sem página aberta, continua avisando que espera no terminal', () => {
    setViewers(0);
    expect(openRequest('x1', { tool_name: 'Bash', tool_input: { command: 'x' } })).toBeUndefined();
    expect(store.agents.get('x1')).toMatchObject({ status: 'waiting', activity: 'Aguardando aprovação no terminal' });
  });

  it('o hook de permissão é o que espera a resposta, com prazo maior que o dele', () => {
    const args = codexArgs(agent('x1', 'codex'), false, undefined, '/tmp/p.md');
    const hook = args.find((a) => a.startsWith('hooks.PermissionRequest='))!;
    expect(hook).toContain('office-permission.mjs');
    expect(hook).toContain('timeout=1860');
    expect(args.find((a) => a.startsWith('hooks.Stop='))).toContain('office-hook.mjs');
  });
});
