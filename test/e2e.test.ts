// Ponta a ponta: a interface compilada num Chrome/Chromium/Edge headless, clicando e digitando
// como você faria, com o servidor real e o Claude falso. Pula se não houver navegador
// (defina CHROME_PATH para escolher um).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Agent } from '../shared/types.ts';
import { killAll } from '../server/agents.ts';
import { buildApp } from '../server/app.ts';
import { which } from '../server/platform.ts';
import { store } from '../server/store.ts';
import { toScreen } from '../web/iso.ts';
import { VIEW, cellRect, deskSpot } from '../web/office.ts';
import { BASE, PORT, api, makeRepo, tempDir, transcriptLine, waitFor } from './helpers.ts';

function findChrome(): string | undefined {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const name of ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge-stable', 'brave-browser', 'brave']) {
    const bin = which(name);
    if (bin) return bin;
  }
  const fixed = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return fixed.find((p) => fs.existsSync(p));
}

const chrome = findChrome();

describe.skipIf(!chrome)('interface (navegador headless)', () => {
  let app: FastifyInstance;
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    app = await buildApp({ port: PORT });
    await app.listen({ host: '127.0.0.1', port: PORT });
    browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--window-size=1400,900'] });
    page = await browser.newPage();
    await page.setViewport({ width: 1400, height: 900 });
  });

  afterAll(async () => {
    await browser?.close();
    killAll();
    await app?.close();
  });

  const agents = () => [...store.agents.values()];
  const byName = (name: string) => agents().find((a) => a.name === name);
  const status = (id: string) => store.agents.get(id)?.status;
  const waitStatus = (id: string, s: Agent['status'], timeout = 8000) =>
    waitFor(() => status(id) === s, timeout, `agente ficar "${s}" (está "${status(id)}")`);

  /** Texto do terminal visível agora. */
  const screen = () => page.$eval('.term:not([hidden]) .xterm-rows', (el) => el.textContent ?? '').catch(() => '');
  const waitScreen = (text: string, timeout = 8000) =>
    waitFor(async () => (await screen()).includes(text), timeout, `"${text}" no terminal`);

  async function typeInTerminal(text: string) {
    await page.focus('.term:not([hidden]) textarea');
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
  }

  /** Câmera atual do mapa (o canvas a expõe em data-cam: "x,y,zoom"). */
  async function camera() {
    const [x, y, z] = (await page.$eval('#office canvas', (c) => (c as HTMLCanvasElement).dataset.cam ?? '0,0,1')).split(',').map(Number);
    return { x, y, z };
  }

  /** Ponto da planta → ponto da página (a câmera está na tela: projeta antes). */
  async function worldToPage(wx: number, wy: number) {
    const box = (await (await page.$('#office canvas'))!.boundingBox())!;
    const c = await camera();
    const s = toScreen({ x: wx, y: wy }, VIEW);
    return { x: box.x + box.width / 2 + (s.x - c.x) * c.z, y: box.y + box.height / 2 + (s.y - c.y) * c.z };
  }

  async function clickWorld(wx: number, wy: number) {
    const p = await worldToPage(wx, wy);
    await page.mouse.click(p.x, p.y);
  }

  /**
   * Arrasta o mapa até o ponto do mundo ficar perto do meio da tela. Sempre arrasta a partir do
   * centro do mapa, em passos que cabem na tela: o ponto pode começar fora da área visível.
   */
  async function revealWorld(wx: number, wy: number) {
    const box = (await (await page.$('#office canvas'))!.boundingBox())!;
    const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const maxX = box.width / 2 - 20;
    const maxY = box.height / 2 - 20;
    for (let i = 0; i < 20; i++) {
      const p = await worldToPage(wx, wy);
      const dx = center.x - p.x;
      const dy = center.y - p.y;
      if (Math.abs(dx) < 30 && Math.abs(dy) < 30) return;
      const step = { x: Math.max(-maxX, Math.min(maxX, dx)), y: Math.max(-maxY, Math.min(maxY, dy)) };
      await page.mouse.move(center.x, center.y);
      await page.mouse.down();
      await page.mouse.move(center.x + step.x, center.y + step.y, { steps: 5 });
      await page.mouse.up();
    }
    throw new Error(`não consegui levar o ponto (${wx}, ${wy}) para o meio do mapa`);
  }

  /**
   * Clica no elemento que existe agora. A lista do escritório e as abas são redesenhadas quando um
   * agente muda: pegar o elemento e só depois clicar podia cair num nó que já saiu da página
   * ("Node is detached"), principalmente no Windows, que é mais lento.
   */
  async function clickNow(selector: string) {
    await page.waitForSelector(selector);
    await waitFor(() => page.$eval(selector, (el) => ((el as HTMLElement).click(), true)).catch(() => false), 5000, `clicar em ${selector}`);
  }

  /** O git fica só no explorador: abre o 📁 Arquivos (se ainda não está aberto) no modo Git. */
  async function openGit() {
    if (await page.$('#files-view[hidden]')) {
      await page.click('#act-files');
      await page.waitForSelector('#files-view:not([hidden])');
    }
    await page.click('#files-modes button[data-mode="git"]');
    await page.waitForSelector('#git-pane:not([hidden]) #git .branch');
  }

  async function closeExplorer() {
    if (!(await page.$('#tabs .tab.files'))) return;
    await page.click('#tabs .tab.files .close');
    await page.waitForSelector('#files-view[hidden]');
  }

  async function hireViaTab(name: string): Promise<Agent> {
    const before = new Set(agents().map((a) => a.id));
    await page.click('#tab-actions [title="Contratar agente"]');
    await page.waitForSelector('#dlg-agent[open]');
    await page.type('#dlg-agent input[name=name]', name);
    await page.keyboard.press('Enter');
    const a = await waitFor(() => agents().find((x) => !before.has(x.id)), 5000, 'agente novo');
    await waitScreen('FAKE CLAUDE');
    return a;
  }

  it('regressão: o git carrega no explorador logo depois de abrir a página', async () => {
    const repo = makeRepo('e2e-repo');
    await api('POST', '/api/rooms', { path: repo });
    await page.goto(BASE);
    // O painel lateral não tem mais git: ele fica só no modo Git do explorador.
    expect(await page.$('#sidebar #git')).toBeNull();
    await page.waitForSelector('#tab-actions:not([hidden]) #act-files');
    await openGit();
    expect(await page.$eval('#git', (e) => e.textContent)).toContain('main');
    await closeExplorer();
  });

  it('regressão: Enter no diálogo cria a sala (antes acionava "Cancelar")', async () => {
    const dir = tempDir('e2e-sala');
    await page.click('#btn-add-room');
    await page.waitForSelector('#dlg-room[open]');
    await page.type('#dlg-room input[name=path]', dir);
    await page.keyboard.press('Enter');
    await waitFor(() => [...store.rooms.values()].some((r) => r.path === dir), 5000, 'sala criada');
    await page.waitForFunction(() => !document.querySelector('#dlg-room[open]'));
  });

  it('contratar pelo "+" abre o terminal do agente', async () => {
    const a = await hireViaTab('Ana');
    await waitStatus(a.id, 'idle');
    const tabs = await page.$$eval('#tabs .tab', (els) => els.map((e) => e.textContent));
    expect(tabs.some((t) => t?.includes('Ana'))).toBe(true);
    // Contratar, terminal e arquivos ficam à direita das abas, e não mais no painel lateral.
    expect(await page.$$eval('#tab-actions:not([hidden]) button:not([hidden])', (els) => els.map((e) => e.textContent))).toEqual(['+ Agente', '>_ Terminal', '📁 Arquivos']);
    expect(await page.$('#room-info [data-act=hire], #room-info [data-act=shell], #git-panel')).toBeNull();
  });

  it('regressão: as respostas automáticas do terminal não marcam como visto quem terminou', async () => {
    const a = byName('Ana')!;
    await typeInTerminal('prompt oi');
    await waitStatus(a.id, 'done');
    // O Claude falso consulta o terminal (ESC [ c) depois de terminar; o xterm responde sozinho.
    // Antes, essa resposta contava como digitação e o agente saía da fila sem você ler.
    await new Promise((r) => setTimeout(r, 2000));
    expect(status(a.id)).toBe('done');
    await page.waitForFunction(() => document.querySelector('#btn-inbox:not([hidden])'));
  });

  it('regressão: abrir um agente encerrado mostra a última saída dele, e retomar volta ao terminal', async () => {
    const a = byName('Ana')!;
    await typeInTerminal('/exit');
    await waitStatus(a.id, 'exited');
    await page.waitForSelector('#exited:not([hidden])');

    // Sai da aba e volta: antes, o terminal de quem encerrou ficava escondido e o erro sumia.
    await page.click('#tab-actions [title^="Novo terminal"]');
    const shell = await waitFor(() => agents().find((x) => x.kind === 'shell'), 5000, 'terminal');
    await page.waitForFunction(() => document.querySelector('#tabs .tab.active')?.textContent?.includes('Terminal'));
    await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#tabs .tab')].find((t) => t.textContent?.includes('Ana'))?.click());
    await page.waitForFunction(() => document.querySelector('#tabs .tab.active')?.textContent?.includes('Ana'));
    await page.waitForSelector('#exited:not([hidden])');
    await waitScreen('feito: oi');
    await api('DELETE', `/api/agents/${shell.id}`);
    await page.waitForFunction(() => ![...document.querySelectorAll('#tabs .tab')].some((t) => t.textContent?.includes('Terminal')));

    await page.click('#btn-resume');
    await waitScreen('mode=resume');
    await waitStatus(a.id, 'idle');
    await page.waitForSelector('#exited[hidden]');
  });

  it('regressão: retomar quem nunca conversou começa uma conversa nova em vez de travar', async () => {
    const b = await hireViaTab('Bruno');
    await waitStatus(b.id, 'idle');
    await typeInTerminal('/exit');
    await waitStatus(b.id, 'exited');
    await page.click('#btn-resume');
    await waitStatus(b.id, 'idle');
    // Só a parte visível do terminal: no Windows o ConPTY limpa a tela quando o processo novo
    // começa, então a sessão antiga não aparece aqui (a contagem das duas está no teste do servidor).
    await waitScreen('mode=new');
    expect(await screen()).not.toContain('No conversation found');
  });

  it('contexto grande com o cache frio: o aviso sugere a sessão nova, dá para dispensar, e a sessão nova começa com o resumo', async () => {
    const b = byName('Bruno')!;
    await typeInTerminal('contexto 700000 120');
    await waitScreen('stop=ok');
    await waitStatus(b.id, 'done');
    // Parado e aberto: a próxima mensagem releria tudo. Sessão nova primeiro, ou continuar nesta.
    await page.waitForFunction(() => document.querySelector('#exited:not([hidden]) #exited-text')?.textContent?.includes('700,0 mil tokens'));
    expect(await page.$eval('#btn-resume', (e) => e.textContent)).toBe('Sessão nova com resumo');
    expect(await page.$eval('#btn-resume-alt', (e) => e.textContent)).toBe('Continuar nesta');
    await page.click('#btn-resume-alt');
    await page.waitForSelector('#exited[hidden]');

    // Saiu: o aviso volta junto com o "saiu do escritório", e retomar inteira continua possível.
    await typeInTerminal('/exit');
    await waitStatus(b.id, 'exited');
    await page.waitForFunction(() => document.querySelector('#btn-resume-alt:not([hidden])')?.textContent === 'Retomar inteira');
    const old = agents().find((x) => x.id === b.id)!.sessionId;
    await page.click('#btn-resume');
    await waitScreen('contexto-inicial=# Continuação: resumo do escritório para Bruno');
    await waitStatus(b.id, 'idle');
    expect(agents().find((x) => x.id === b.id)!.sessionId).not.toBe(old);
    await page.waitForSelector('#exited[hidden]');
  });

  it('terminal comum: abre, roda comando e `exit` fecha a aba', async () => {
    const before = new Set(agents().map((a) => a.id));
    await page.click('#tab-actions [title^="Novo terminal"]');
    const sh = await waitFor(() => agents().find((x) => !before.has(x.id) && x.kind === 'shell'), 5000, 'terminal novo');
    await page.waitForFunction(() => document.querySelector('#tabs .tab.active')?.textContent?.includes('Terminal'));
    await typeInTerminal(process.platform === 'win32' ? 'echo ola-terminal' : 'echo ola-$((1+1))');
    await waitScreen(process.platform === 'win32' ? 'ola-terminal' : 'ola-2');
    await typeInTerminal('exit');
    await waitFor(() => !store.agents.has(sh.id), 5000, 'aba fechar');
    await page.waitForFunction(() => ![...document.querySelectorAll('#tabs .tab')].some((t) => t.textContent?.includes('Terminal')));
  });

  it('regressão: Ctrl+Shift+V cola uma vez só (o navegador já colava, e o escritório colava de novo)', async () => {
    // Com permissão de ler a área de transferência, como num navegador em que você já permitiu.
    await browser.defaultBrowserContext().overridePermissions(BASE, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
    const before = new Set(agents().map((a) => a.id));
    await page.click('#tab-actions [title^="Novo terminal"]');
    const sh = await waitFor(() => agents().find((x) => !before.has(x.id) && x.kind === 'shell'), 5000, 'terminal novo');
    await page.waitForFunction(() => document.querySelector('#tabs .tab.active')?.textContent?.includes('Terminal'));
    const cmd = process.platform === 'win32' ? 'echo colado' : 'echo col$((2+3))';
    const out = process.platform === 'win32' ? 'colado' : 'col5';
    await page.bringToFront();
    await page.evaluate((text) => navigator.clipboard.writeText(text), cmd);
    await page.focus('.term:not([hidden]) textarea');
    await page.keyboard.down('Control');
    await page.keyboard.down('Shift');
    await page.keyboard.press('KeyV');
    await page.keyboard.up('Shift');
    await page.keyboard.up('Control');
    await new Promise((r) => setTimeout(r, 300));
    await page.keyboard.press('Enter');
    await waitScreen(out);
    // Colado duas vezes, a linha vira "echo col5echo col5" e a saída, "col5echo col5".
    expect(await screen()).not.toContain(`${out}echo`);
    await typeInTerminal('exit');
    await waitFor(() => !store.agents.has(sh.id), 5000, 'aba fechar');
  });

  it('Alt+1 troca para a primeira aba da sala', async () => {
    await page.keyboard.down('Alt');
    await page.keyboard.press('Digit1');
    await page.keyboard.up('Alt');
    await page.waitForFunction(() => document.querySelector('#tabs .tab.active')?.textContent?.includes('Ana'));
  });

  it('regressão: atualizar um agente não recria as abas (o clique no "+" ou no 📁 caía num botão trocado)', async () => {
    // Mudança de status redesenha a aba de verdade (a cor da bolinha): espera os agentes assentarem.
    const ids = await page.$$eval('#tabs .tab[data-id]', (els) => els.map((el) => (el as HTMLElement).dataset.id!));
    await waitFor(() => ids.every((i) => !['starting', 'working'].includes(status(i) ?? '')), 8000, 'os agentes das abas pararem');
    await new Promise((r) => setTimeout(r, 300));
    const tab = (await page.$('#tabs .tab[data-id]'))!;
    const id = await tab.evaluate((el) => (el as HTMLElement).dataset.id!);
    const activity = `atividade ${Date.now()}`;
    store.patchAgent(id, { activity });
    await page.waitForFunction((t) => document.querySelector(`#tabs .tab[title="${t}"]`), {}, activity);
    expect(await tab.evaluate((el) => el.isConnected)).toBe(true);
  });

  it('clicar num arquivo alterado abre as linhas modificadas; Esc volta', async () => {
    const room = [...store.rooms.values()].find((r) => r.path.includes('e2e-repo'))!;
    fs.writeFileSync(path.join(room.path, 'README.md'), '# teste\nlinha nova do e2e\n');
    fs.writeFileSync(path.join(room.path, 'extra.ts'), 'export const x = 1;\n');

    // Clica na parede da sala do repositório no mapa, como você faria.
    const r = cellRect(room.pos!);
    await revealWorld(r.x + r.w / 2, r.y + 20);
    await clickWorld(r.x + 40, r.y + 20);
    await page.waitForFunction((n) => document.querySelector('.room-title')?.textContent === n, {}, room.name);
    await openGit();
    await page.waitForSelector('#git button.file[data-path="README.md"]', { timeout: 8000 });

    await page.click('#git button.file[data-path="README.md"]');
    await page.waitForSelector('#git-main #diff-view:not([hidden]) .dl.add');
    const added = await page.$$eval('#diff-view .dl.add .code', (els) => els.map((e) => e.textContent));
    expect(added).toContain('+ linha nova do e2e');
    expect(await page.$eval('#diff-path', (e) => e.textContent)).toBe('README.md');
    // Números de linha do arquivo novo.
    expect(await page.$$eval('#diff-view .dl.add .no:nth-child(2)', (els) => els.map((e) => e.textContent))).toEqual(['2']);

    await page.click('#diff-next');
    await page.waitForFunction(() => document.querySelector('#diff-path')?.textContent === 'extra.ts');
    await page.waitForSelector('#diff-view .dl.add');

    await page.keyboard.press('Escape');
    await page.waitForSelector('#diff-view[hidden]');
    await closeExplorer();
    expect(await page.$eval('#terminals', (e) => getComputedStyle(e).display)).not.toBe('none');
  });

  it('regressão: atualizar o painel de git sem mudança não recria os botões (o clique que caía no meio se perdia)', async () => {
    await openGit();
    const branch = (await page.$('#git .branch'))!;
    const refreshed = page.waitForResponse((r) => r.url().endsWith('/git'));
    await page.click('#btn-git-refresh');
    await refreshed;
    await new Promise((r) => setTimeout(r, 100));
    expect(await branch.evaluate((b) => b.isConnected)).toBe(true);
  });

  it('regressão: as seções do painel de git recolhem e continuam como você deixou quando a lista muda', async () => {
    const room = [...store.rooms.values()].find((r) => r.path.includes('e2e-repo'))!;
    const isOpen = (sec: string) => page.$eval(`#git details[data-sec="${sec}"]`, (d) => (d as HTMLDetailsElement).open);
    await page.click('#git details[data-sec="working"] > summary');
    await page.click('#git details[data-sec="commits"] > summary');
    expect([await isOpen('working'), await isOpen('commits')]).toEqual([false, true]);

    // Um arquivo novo muda a lista: antes, o painel redesenhado fechava os "Últimos commits".
    fs.writeFileSync(path.join(room.path, 'secoes.txt'), 'x\n');
    await page.click('#btn-git-refresh');
    await page.waitForSelector('#git button.file[data-path="secoes.txt"]');
    expect([await isOpen('working'), await isOpen('commits')]).toEqual([false, true]);
    expect(JSON.parse((await page.evaluate(() => localStorage.getItem('gitSections')))!)).toEqual({ working: false, commits: true });

    // Volta como estava (pelo DOM: com a lista aberta, o resumo pode ficar fora da área visível).
    await page.$eval('#git details[data-sec="working"] > summary', (el) => (el as HTMLElement).click());
    await page.$eval('#git details[data-sec="commits"] > summary', (el) => (el as HTMLElement).click());
    fs.rmSync(path.join(room.path, 'secoes.txt'));
    await page.click('#btn-git-refresh');
    await page.waitForFunction(() => !document.querySelector('#git button.file[data-path="secoes.txt"]'));
    await closeExplorer();
  });

  it('worktree: o painel de git traz o trabalho do agente para a main e encerra o worktree', async () => {
    const room = [...store.rooms.values()].find((r) => r.path.includes('e2e-repo'))!;
    const before = new Set(agents().map((a) => a.id));
    await page.click('#tab-actions [title="Contratar agente"]');
    await page.waitForSelector('#dlg-agent[open]');
    await page.type('#dlg-agent input[name=name]', 'Wanda');
    await page.click('#dlg-agent input[name=worktree]');
    await page.keyboard.press('Enter');
    const a = await waitFor(() => agents().find((x) => !before.has(x.id)), 8000, 'agente com worktree');
    await waitScreen('FAKE CLAUDE');

    const git = (...args: string[]) => execFileSync('git', ['-C', a.cwd, ...args], { stdio: 'pipe' });
    fs.writeFileSync(path.join(a.cwd, 'wt-e2e.ts'), 'export const w = 1;\n');
    git('add', '.');
    git('commit', '-q', '-m', 'Trabalho da Wanda');
    // Com a Wanda selecionada, o 📁 Arquivos abre o worktree dela.
    await openGit();
    expect(await page.$eval('#act-files', (e) => e.getAttribute('title'))).toContain('worktree de Wanda');
    await page.click('#btn-git-refresh');
    await page.waitForSelector('#git button[data-wt=merge]:not([disabled])', { timeout: 8000 });
    expect(await page.$eval('#git .worktree h4', (e) => e.textContent)).toContain('1 commit a mais que main');

    await page.click('#git button[data-wt=merge]');
    await page.waitForSelector('#dlg-confirm[open]');
    await page.click('#dlg-confirm button[value=ok]');
    await page.waitForFunction(() => document.querySelector('#git .worktree h4')?.textContent?.includes('Tudo já está em main'), { timeout: 8000 });
    // O git do Windows (core.autocrlf) grava o arquivo que chega pelo merge com \r\n.
    expect(fs.readFileSync(path.join(room.path, 'wt-e2e.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe('export const w = 1;\n');

    await page.click('#git button[data-wt=remove]');
    await page.waitForSelector('#dlg-worktree-end[open]');
    expect(await page.$eval('#dlg-worktree-end input[name=deleteBranch]', (e) => (e as HTMLInputElement).disabled)).toBe(false);
    await page.click('#dlg-worktree-end input[name=deleteBranch]');
    await page.click('#dlg-worktree-end button[value=ok]');
    await waitFor(() => !store.agents.has(a.id), 8000, 'agente sair');
    await page.waitForSelector('#dlg-worktree-end:not([open])');
    expect(fs.existsSync(a.cwd)).toBe(false);
    expect(execFileSync('git', ['-C', room.path, 'branch', '--list', a.worktreeBranch!]).toString()).toBe('');
    await closeExplorer();
  });

  it.skipIf(process.platform === 'win32')('memória: o indicador mostra desligada, e instalar pelo diálogo liga', async () => {
    // ai-memory falso: /healthz responde quando o container do Docker falso está rodando.
    const tmp = process.env.AI_OFFICE_TMP!;
    const running = () => {
      const f = path.join(tmp, 'docker-state.json');
      return fs.existsSync(f) && JSON.parse(fs.readFileSync(f, 'utf8')).containers['ai-memory']?.running;
    };
    const health = http.createServer((req, res) => {
      res.statusCode = req.url === '/healthz' && running() ? 200 : 503;
      res.end();
    });
    await new Promise<void>((r) => health.listen(0, '127.0.0.1', r));
    process.env.AI_OFFICE_MEMORY_URL = `http://127.0.0.1:${(health.address() as AddressInfo).port}`;
    const release = process.env.AI_OFFICE_MEMORY_RELEASE!;
    fs.mkdirSync(release, { recursive: true });
    const body = fs.readFileSync(path.resolve('test/fixtures/fake-ai-memory.mjs'));
    fs.writeFileSync(path.join(release, 'ai-memory-wrapper'), body);
    fs.writeFileSync(path.join(release, 'ai-memory-wrapper.sha256'), createHash('sha256').update(body).digest('hex'));
    try {
      await page.click('#btn-memory');
      await page.waitForSelector('#dlg-memory[open]');
      await page.waitForFunction(() => document.querySelector('#btn-memory')?.textContent === 'Memória: desligada');
      expect(await page.$$eval('#mem-checks li.ok', (els) => els.length)).toBe(0);
      expect(await page.$eval('#mem-plan', (e) => (e as HTMLElement).hidden)).toBe(false);

      await page.click('#mem-install');
      await page.waitForFunction(() => document.querySelector('#btn-memory')?.textContent === 'Memória: ligada', { timeout: 15000 });
      await page.waitForFunction(() => document.querySelectorAll('#mem-checks li.ok').length === 3);
      expect(await page.$eval('#mem-step', (e) => e.textContent)).toContain('Pronto');
      expect(await page.$eval('#mem-install', (e) => (e as HTMLElement).hidden)).toBe(true);
      await page.click('#dlg-memory button[value=cancel]');
    } finally {
      health.close();
    }
  });

  it('Obsidian: escolhe a pasta, liga e o espelho aparece no vault', async () => {
    const vault = path.join(process.env.AI_OFFICE_TMP!, 'e2e-vault');
    await page.goto(BASE);
    await page.waitForSelector('#office canvas');
    await clickNow('#btn-obsidian');
    await page.waitForSelector('#dlg-obsidian[open]');
    expect(await page.$eval('#btn-obsidian', (e) => e.className)).toContain('off');
    expect(await page.$eval('#obs-state', (e) => e.textContent)).toContain('Escolha a pasta');
    // Ligar sem pasta: o erro aparece no diálogo.
    await page.click('#obs-enabled');
    await page.click('#obs-save');
    await page.waitForFunction(() => !(document.querySelector('#dlg-obsidian .error') as HTMLElement).hidden);
    await page.type('#obs-vault', vault);
    await page.click('#obs-save');
    await page.waitForFunction(() => document.querySelector('#btn-obsidian')?.className.includes('on'), { timeout: 10000 });
    await page.waitForFunction(() => document.querySelector('#obs-state')?.textContent?.startsWith('Sincronizado'));
    expect(fs.existsSync(path.join(vault, 'ai-memory', 'Início.md'))).toBe(true);
    expect(fs.existsSync(path.join(vault, 'Minhas notas'))).toBe(true);
    await page.click('#obs-enabled');
    await page.click('#obs-save');
    await page.waitForFunction(() => document.querySelector('#btn-obsidian')?.className.includes('off'));
    await page.click('#dlg-obsidian button[value=cancel]');
  });

  it('isométrico: clicar na mesa de um agente no mapa abre o terminal dele', async () => {
    const room = [...store.rooms.values()].find((r) => r.path.includes('e2e-repo'))!;
    // Um colega novo, que ninguém abriu ainda.
    const hired = (await api<Agent>('POST', '/api/agents', { roomId: room.id, name: 'Mesa' })).data;
    await page.waitForFunction((n) => [...document.querySelectorAll('#tabs .tab')].some((t) => t.textContent?.includes(n)), {}, hired.name);
    // As mesas são ocupadas na ordem de chegada; terminais comuns não sentam.
    const seated = agents()
      .filter((a) => a.roomId === room.id && a.kind !== 'shell')
      .sort((a, b) => a.createdAt - b.createdAt);
    const i = seated.findIndex((a) => a.id === hired.id);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(i).toBeLessThan(7);
    expect(await page.$eval('#tabs .tab.active', (t) => t.textContent ?? '').catch(() => '')).not.toContain(hired.name);
    const target = hired;
    const { desk } = deskSpot(cellRect(room.pos!), i);
    // Clica no tampo, um pouco atrás da base: é a mesa em pé, não o chão da sala.
    await revealWorld(desk.x, desk.y);
    await clickWorld(desk.x - 6, desk.y - 6);
    await page.waitForFunction((n) => document.querySelector('#tabs .tab.active')?.textContent?.includes(n), {}, target.name);
  });

  it('arrastar o mapa move a câmera e não conta como clique', async () => {
    const before = await camera();
    const box = (await (await page.$('#office canvas'))!.boundingBox())!;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx - 120, cy - 60, { steps: 6 });
    await page.mouse.up();
    const after = await camera();
    expect(after.x - before.x).toBeCloseTo(120 / before.z, 0);
    expect(after.y - before.y).toBeCloseTo(60 / before.z, 0);
    // Soltar o mouse sobre um "+" no fim de um arraste não abre o diálogo de sala.
    expect(await page.$('#dlg-room[open]')).toBeNull();
  });

  it('a rodinha do mouse muda o zoom', async () => {
    const before = await camera();
    const box = (await (await page.$('#office canvas'))!.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel({ deltaY: before.z >= 3 ? 200 : -200 });
    await page.waitForFunction((z) => !(document.querySelector('#office canvas') as HTMLCanvasElement).dataset.cam?.endsWith(`,${z}`), {}, before.z);
  });

  it('o "+" ao lado de uma sala cria a sala nova naquela vaga', async () => {
    const dir = tempDir('e2e-vaga');
    const { freeCells } = await import('../shared/building.ts');
    const cell = freeCells([...store.rooms.values()]).find((c) => c.y >= 1)!;
    const r = cellRect(cell);
    await revealWorld(r.x + r.w / 2, r.y + r.h / 2);
    await clickWorld(r.x + r.w / 2, r.y + r.h / 2);
    await page.waitForSelector('#dlg-room[open]');
    expect(await page.$eval('#dlg-room-where', (e) => e.textContent)).toContain('vaga que você clicou');
    await page.type('#dlg-room input[name=path]', dir);
    await page.keyboard.press('Enter');
    const created = await waitFor(() => [...store.rooms.values()].find((x) => x.path === dir), 5000, 'sala criada');
    expect(created.pos).toEqual(cell);
  });

  it('regressão: atualizar um agente não recria os botões do elevador (o clique caía num botão trocado)', async () => {
    const before = await page.$('#elevator .floor.add');
    const a = agents().find((x) => x.kind !== 'shell')!;
    // Qualquer mudança de agente que não mexe no painel: antes, o painel inteiro era recriado.
    store.patchAgent(a.id, { activity: `atividade ${Date.now()}` });
    await new Promise((r) => setTimeout(r, 300));
    expect(await before!.evaluate((el) => el.isConnected)).toBe(true);
  });

  it('andares: cria pelo elevador, sobe e desce com Alt+PageUp/PageDown, e o térreo não tem vagas', async () => {
    const current = () => page.$eval('#elevator .floor.current', (b) => (b as HTMLElement).dataset.floor ?? '');
    await page.click('#elevator .floor.add');
    await page.waitForSelector('#dlg-floor[open]');
    await page.type('#dlg-floor input[name=name]', 'Freelance');
    await page.keyboard.press('Enter');
    const freela = await waitFor(() => [...store.floors.values()].find((f) => f.name === 'Freelance'), 5000, 'andar criado');
    // Criar o andar já leva até ele.
    await waitFor(async () => (await current()) === freela.id, 5000, 'elevador no andar novo');

    const geral = [...store.floors.values()].sort((a, b) => a.order - b.order)[0];
    await page.keyboard.down('Alt');
    await page.keyboard.press('PageDown');
    await page.keyboard.up('Alt');
    await waitFor(async () => (await current()) === geral.id, 5000, 'desceu para o primeiro andar');

    await page.keyboard.down('Alt');
    await page.keyboard.press('PageDown');
    await page.keyboard.up('Alt');
    await waitFor(async () => (await current()) === 'terreo', 5000, 'desceu para o térreo');

    // Clicar no botão do andar também leva até ele.
    await page.click(`#elevator .floor[data-floor="${geral.id}"]`);
    await waitFor(async () => (await current()) === geral.id, 5000, 'voltou pelo botão');
  });

  it('padrões do andar: o ✎ do elevador desliga a co-autoria e grava as instruções', async () => {
    const geral = [...store.floors.values()].sort((a, b) => a.order - b.order)[0];
    await page.goto(BASE);
    await page.click(`#elevator .floor[data-floor="${geral.id}"]`);
    await page.click('#elevator .floor.edit');
    await page.waitForSelector('#dlg-floor[open]');
    expect(await page.$eval('#dlg-floor input[name=coAuthor]', (i) => (i as HTMLInputElement).checked)).toBe(true);
    await page.click('#dlg-floor input[name=coAuthor]');
    await page.type('#dlg-floor textarea[name=instructions]', 'Commits resumidos');
    await page.click('#dlg-floor button[value=ok]');
    await waitFor(() => store.floors.get(geral.id)?.defaults?.instructions === 'Commits resumidos', 5000, 'padrões salvos');
    expect(store.floors.get(geral.id)!.defaults).toEqual({ coAuthor: false, instructions: 'Commits resumidos' });

    // Reabrir mostra o que foi salvo; desfaz para não afetar os outros testes.
    await page.click('#elevator .floor.edit');
    await page.waitForSelector('#dlg-floor[open]');
    expect(await page.$eval('#dlg-floor input[name=coAuthor]', (i) => (i as HTMLInputElement).checked)).toBe(false);
    expect(await page.$eval('#dlg-floor textarea[name=instructions]', (t) => (t as HTMLTextAreaElement).value)).toBe('Commits resumidos');
    await page.click('#dlg-floor input[name=coAuthor]');
    await page.$eval('#dlg-floor textarea[name=instructions]', (t) => ((t as HTMLTextAreaElement).value = ''));
    await page.click('#dlg-floor button[value=ok]');
    await waitFor(() => !store.floors.get(geral.id)?.defaults, 5000, 'padrões limpos');
  });

  it('regressão: voltar a um andar com outro zoom desenha o céu na tela toda (sobrava uma borda verde)', async () => {
    const current = () => page.$eval('#elevator .floor.current', (b) => (b as HTMLElement).dataset.floor ?? '');
    const go = async (id: string) => {
      await page.click(`#elevator .floor[data-floor="${id}"]`);
      await waitFor(async () => (await current()) === id, 5000, `andar ${id}`);
    };
    const geral = [...store.floors.values()].sort((a, b) => a.order - b.order)[0];
    await page.goto(BASE);
    await page.waitForSelector(`#elevator .floor[data-floor="${geral.id}"]`);
    // Andar afastado ao máximo, térreo aproximado ao máximo: o canvas interno fica pequeno.
    await go(geral.id);
    for (let i = 0; i < 6; i++) await page.click('#map-zoom-out');
    await go('terreo');
    for (let i = 0; i < 6; i++) await page.click('#map-zoom-in');
    await go(geral.id);
    expect((await camera()).z).toBe(0.5);
    // O canto da tela é céu, não o verde de reserva que aparece fora do desenho.
    const corner = await page.$eval('#office canvas', (c) => [...(c as HTMLCanvasElement).getContext('2d')!.getImageData(2, 2, 1, 1).data.slice(0, 3)]);
    expect(corner).not.toEqual([0x2f, 0x6b, 0x33]);
  });

  it('lista do escritório: mostra os agentes por andar, busca sem acento e clicar abre o terminal', async () => {
    const ana = byName('Ana')!;
    await page.waitForSelector(`#dir-tree .dir-agent[data-agent="${ana.id}"]`);
    // Busca: só sobra o caminho até quem bate.
    await page.type('#dir-search', 'ANA');
    await page.waitForFunction(() => [...document.querySelectorAll('#dir-tree .dir-agent b')].every((b) => b.textContent === 'Ana'));
    await page.click(`#dir-tree .dir-agent[data-agent="${ana.id}"]`);
    await page.waitForFunction(() => document.querySelector('#tabs .tab.active')?.textContent?.includes('Ana'));
    // Limpa a busca.
    await page.click('#dir-search', { count: 3 });
    await page.keyboard.press('Backspace');
    await page.waitForFunction(() => document.querySelectorAll('#dir-tree .dir-agent').length > 1);
  });

  it('contadores do topo batem com o escritório', async () => {
    const salas = await page.$eval('#counters .counter.salas b', (b) => b.textContent);
    expect(Number(salas)).toBe(store.rooms.size);
    const agentes = await page.$eval('#counters .counter.agentes b', (b) => b.textContent);
    expect(Number(agentes)).toBe(agents().filter((a) => a.kind !== 'shell').length);
  });

  it('a atividade flutua sobre o mapa e dá para recolher', async () => {
    await page.click('#activity-toggle');
    await page.waitForSelector('#activity-float.collapsed');
    await page.click('#activity-toggle');
    await page.waitForSelector('#activity-float:not(.collapsed)');
  });

  it('o ⇥ esconde o painel da direita, o terminal ocupa o espaço, e a escolha vale depois de recarregar', async () => {
    const width = () => page.$eval('.terminal-pane', (e) => e.getBoundingClientRect().width);
    const before = await width();
    await page.click('#btn-sidebar');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#sidebar')!).display === 'none');
    expect(await width()).toBeGreaterThan(before + 200);
    await page.reload();
    await page.waitForSelector('#office canvas');
    expect(await page.$eval('#sidebar', (e) => getComputedStyle(e).display)).toBe('none');
    expect(await page.$eval('#btn-sidebar', (e) => e.getAttribute('title'))).toBe('Mostrar o painel da direita');
    await page.click('#btn-sidebar');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#sidebar')!).display !== 'none');
  });

  it('sala de guerra: abre um incidente pelo mapa, conversa pelo chat e encerrar devolve o agente à mesa', async () => {
    const roomId = byName('Ana')!.roomId;
    const floorId = store.rooms.get(roomId)!.floorId!;
    const { data: zeca } = await api<Agent>('POST', '/api/agents', { roomId, name: 'Zeca' });
    await waitStatus(zeca.id, 'idle');
    await page.click(`#elevator .floor[data-floor="${floorId}"]`);

    // A sala de guerra fica em cima do elevador e começa livre (luz apagada).
    const r = cellRect({ x: 0, y: 1 });
    await revealWorld(r.x + r.w / 2, r.y + r.h / 2);
    // Na parte de cima: embaixo do mapa fica o painel de atividade.
    await clickWorld(r.x + 40, r.y + 60);
    await page.waitForSelector('#war-panel:not([hidden])');
    expect(await page.$eval('#war-title', (e) => e.textContent)).toContain('livre');

    await page.click('#war-open');
    await page.waitForSelector('#dlg-incident[open]');
    await page.type('#dlg-incident input[name=title]', '503 na API');
    await page.click(`#incident-who input[name=agent][value="${zeca.id}"]`);
    await page.click('#incident-submit');
    const incident = await waitFor(() => [...store.incidents.values()].find((i) => i.title === '503 na API'), 5000, 'incidente aberto');
    expect(incident.participants).toEqual([zeca.id]);

    // As abas são os participantes e o terminal comum da sala de guerra, que já abre sozinho.
    await page.waitForFunction(() => document.querySelector('#tabs .tab.active')?.textContent?.includes('Zeca'));
    await page.waitForFunction(() => [...document.querySelectorAll('#tabs .tab')].some((t) => t.textContent?.includes('Terminal 1')));
    // A resposta ao convite vira um card com quem respondeu e o botão, sem o texto (ele está no terminal).
    await page.waitForSelector('#war-chat .msg.agente', { timeout: 10_000 });
    const card = await page.$eval('#war-chat .msg.agente', (li) => ({ text: li.textContent ?? '', body: !!li.querySelector('.msg-text'), open: li.querySelector('.msg-open')?.textContent }));
    expect(card.open).toContain('Zeca');
    expect(card.body).toBe(false);
    expect(card.text).not.toContain('feito:');

    // Digitar @ sugere quem está na sala; Tab completa.
    await page.focus('#war-input');
    await page.keyboard.type('@ze');
    await page.waitForSelector('#war-mentions:not([hidden]) li.active');
    expect(await page.$eval('#war-mentions li.active b', (e) => e.textContent)).toBe('@zeca');
    await page.keyboard.press('Tab');
    expect(await page.$eval('#war-input', (e) => (e as HTMLTextAreaElement).value)).toBe('@zeca ');
    expect(await page.$eval('#war-mentions', (e) => (e as HTMLElement).hidden)).toBe(true);

    // Enter envia; a mensagem aparece no chat e chega no terminal do agente.
    await page.keyboard.type('olha o timeout');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => [...document.querySelectorAll('#war-chat .msg.voce')].some((li) => li.textContent?.includes('olha o timeout')));
    expect(await page.$eval('#war-input', (e) => (e as HTMLTextAreaElement).value)).toBe('');
    await waitScreen('só para você: @zeca olha o timeout', 10_000);

    // @ de quem não está na sala: avisa e não manda.
    await page.type('#war-input', '@ninguem oi');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#war-error:not([hidden])');
    expect(await page.$eval('#war-error', (e) => e.textContent)).toContain('@ninguem');
    await page.$eval('#war-input', (e) => ((e as HTMLTextAreaElement).value = ''));

    await page.click('#war-close');
    await page.waitForSelector('#dlg-close-incident[open]');
    await page.type('#dlg-close-incident textarea[name=resolution]', 'Timeout ajustado');
    await page.click('#dlg-close-incident button[value=ok]');
    await waitFor(() => !store.incidents.has(incident.id), 5000, 'incidente encerrado');
    expect(store.agents.get(zeca.id)?.incidentId).toBeUndefined();
    await page.waitForSelector('#war-open:not([hidden])');
    expect(fs.readFileSync(incident.file, 'utf8')).toContain('Timeout ajustado');
  });

  it('regressão: o piso de madeira é só madeira (a metadata do PixelLab vinha com os cantos trocados)', async () => {
    const grassPixels = await page.evaluate(async () => {
      const img = new Image();
      img.src = 'sprites/madeira.png';
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let green = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 1] > d[i] + 20 && d[i + 1] > d[i + 2]) green++;
      return green;
    });
    expect(grassPixels).toBe(0);
  });

  describe('explorador de arquivos', () => {
    let repo = '';
    const gitIn = (...args: string[]) =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=Teste', '-c', 'user.email=teste@example.com', ...args], { stdio: 'pipe' });
    /** Texto do editor visível (o Monaco só desenha as linhas na tela). */
    const editorText = () => page.$eval('#files-editor .view-lines', (el) => (el as HTMLElement).innerText.replace(/\u00a0/g, ' ')).catch(() => '');
    const node = (p: string) => `#files-tree .node[data-path="${p}"]`;

    beforeAll(async () => {
      repo = makeRepo('e2e-explorador');
      fs.mkdirSync(path.join(repo, 'src'));
      fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const a = 1;\n');
      gitIn('add', '-A');
      gitIn('commit', '-q', '-m', 'adiciona app');
      gitIn('checkout', '-q', '-b', 'feat/y');
      fs.writeFileSync(path.join(repo, 'README.md'), '# teste\nda branch feat/y\n');
      gitIn('commit', '-q', '-am', 'muda o readme na branch');
      gitIn('checkout', '-q', 'main');
      const { data: room } = await api('POST', '/api/rooms', { path: repo });
      // Pela lista da esquerda: arrastar o mapa até a sala era lento no CI do Windows (estourava o tempo).
      const head = `#directory .dir-room-head[data-room="${room.id}"]`;
      await page.waitForSelector(head);
      await clickNow(head);
      await page.waitForFunction((n) => document.querySelector('.room-title')?.textContent === n, {}, room.name);
    });

    it('o 📁 abre o explorador numa aba da sala; um arquivo da árvore abre, edita e salva com Ctrl+S', async () => {
      await page.click('#tab-actions [title="Arquivos e histórico da sala"]');
      await page.waitForSelector(`#files-view:not([hidden]) ${node('src')}`);
      await page.waitForSelector('#tabs .tab.files.active');
      expect(await page.$eval('#terminals', (e) => getComputedStyle(e).display)).toBe('none');
      await page.click(node('src'));
      await (await page.waitForSelector(node('src/app.ts')))!.click();
      await waitFor(async () => (await editorText()).includes('export const a = 1;'), 15000, 'o arquivo no editor');

      await page.click('#files-editor .view-lines');
      await page.keyboard.down('Control');
      await page.keyboard.press('End');
      await page.keyboard.up('Control');
      await page.keyboard.type('// editado');
      await page.waitForFunction(() => document.querySelector('#files-path')?.textContent?.endsWith('●'));
      await page.keyboard.down('Control');
      await page.keyboard.press('KeyS');
      await page.keyboard.up('Control');
      await waitFor(() => fs.readFileSync(path.join(repo, 'src', 'app.ts'), 'utf8').includes('// editado'), 5000, 'salvar no disco');
      await page.waitForFunction(() => document.querySelector('#files-path')?.textContent === 'src/app.ts');
      // A árvore marca o arquivo alterado, e a pasta dele.
      await page.waitForSelector(`${node('src/app.ts')}.mk-M`);
      await page.waitForSelector(`${node('src')}.mk-dir`);
    });

    it('não salva por cima do que mudou no disco; "Recarregar do disco" traz a versão nova', async () => {
      fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const a = 2; // do agente\n');
      await page.click('#files-editor .view-lines');
      await page.keyboard.type('x');
      await page.keyboard.down('Control');
      await page.keyboard.press('KeyS');
      await page.keyboard.up('Control');
      await page.waitForFunction(() => document.querySelector('#files-msg')?.textContent?.includes('mudou no disco'));
      expect(fs.readFileSync(path.join(repo, 'src', 'app.ts'), 'utf8')).toBe('export const a = 2; // do agente\n');
      await page.click('#files-msg button[data-act="reload"]');
      await waitFor(async () => (await editorText()).includes('do agente'), 5000, 'a versão do disco no editor');
    });

    it('desfazer: a edição não salva, o arquivo lado a lado com o commit e o arquivo inteiro de volta ao commit', async () => {
      const disk = () => fs.readFileSync(path.join(repo, 'src', 'app.ts'), 'utf8');
      // Desfazer edição: volta ao que está no disco.
      await page.click('#files-editor .view-lines');
      await page.keyboard.type('zzz');
      await page.waitForSelector('#files-undo:not([hidden])');
      await page.click('#files-undo');
      await waitFor(async () => !(await editorText()).includes('zzz'), 5000, 'a edição desfeita');
      await page.waitForFunction(() => document.querySelector('#files-path')?.textContent === 'src/app.ts');
      await page.waitForSelector('#files-undo', { hidden: true });

      // Ver alterações: o último commit à esquerda, o arquivo à direita.
      await page.click('#files-changes-btn');
      await page.waitForSelector('#files-changes:not([hidden]) .monaco-diff-editor');
      await page.waitForFunction(() =>
        document.querySelector('#files-changes .editor.original .view-lines')?.textContent?.replace(/\u00a0/g, ' ').includes('export const a = 1;'),
      );
      await page.click('#files-changes-btn');
      await page.waitForSelector('#files-editor:not([hidden])');

      // Desfazer alterações: o arquivo volta ao commit e é salvo; Ctrl+Z traz o texto de antes.
      await page.click('#files-restore');
      await page.waitForSelector('#dlg-confirm[open]');
      await page.click('#dlg-confirm button[value=ok]');
      await waitFor(() => disk() === 'export const a = 1;\n', 5000, 'o arquivo de volta ao commit');
      await page.waitForSelector(`${node('src/app.ts')}:not(.mk-M)`);
      await page.waitForSelector('#files-restore', { hidden: true });
      await page.click('#files-editor .view-lines');
      await page.keyboard.down('Control');
      await page.keyboard.press('KeyZ');
      await page.keyboard.up('Control');
      await waitFor(async () => (await editorText()).includes('do agente'), 5000, 'o Ctrl+Z trazendo o texto de antes');
      expect(disk()).toBe('export const a = 1;\n');
      await page.click('#files-undo');
      await page.waitForSelector('#files-undo', { hidden: true });
    });

    it('a busca acha o texto nos arquivos, abre o arquivo na linha e o Esc volta para a árvore', async () => {
      fs.writeFileSync(path.join(repo, 'src', 'util.ts'), 'linha 1\nlinha 2\nexport function procuraAqui() {}\n');
      await page.click('#files-search');
      await page.keyboard.type('PROCURAAQUI');
      await page.waitForSelector('#files-results:not([hidden]) .hit[data-path="src/util.ts"][data-line="3"]');
      expect(await page.$eval('#files-tree', (e) => (e as HTMLElement).hidden)).toBe(true);
      expect(await page.$eval('#files-results .search-sum', (e) => e.textContent)).toBe('1 resultado em 1 arquivo.');
      expect(await page.$eval('#files-results .hit mark', (e) => e.textContent)).toBe('procuraAqui');

      // Diferenciando maiúsculas, "PROCURAAQUI" não acha nada.
      await page.click('#files-search-case');
      await page.waitForFunction(() => document.querySelector('#files-results .search-sum')?.textContent === 'Nada encontrado.');
      await page.click('#files-search-case');
      await page.waitForSelector('#files-results .hit[data-line="3"]');

      await page.click('#files-results .hit[data-line="3"]');
      await page.waitForFunction(() => document.querySelector('#files-path')?.textContent === 'src/util.ts');
      await waitFor(async () => (await editorText()).includes('procuraAqui'), 5000, 'o arquivo da busca no editor');
      // A ocorrência fica selecionada no editor.
      await page.waitForSelector('#files-editor .selected-text');

      await page.click('#files-search');
      await page.keyboard.press('Escape');
      await page.waitForSelector('#files-results', { hidden: true });
      await page.waitForSelector('#files-tree:not([hidden]) .node[data-path="src"]');
      expect(await page.$eval('#files-search', (e) => (e as HTMLInputElement).value)).toBe('');
      fs.rmSync(path.join(repo, 'src', 'util.ts'));
      await page.click('#files-reload');
    });

    it('cria e apaga arquivo pela árvore', async () => {
      await page.click(node('src'));
      await page.click('#files-new-file');
      await page.waitForSelector('#dlg-file-name[open]');
      await page.type('#dlg-file-name input[name=name]', 'novo.ts');
      await page.keyboard.press('Enter');
      // O arquivo novo já abre no editor.
      await page.waitForSelector(`${node('src/novo.ts')}.open`);
      expect(fs.existsSync(path.join(repo, 'src', 'novo.ts'))).toBe(true);

      await page.click(node('src/novo.ts'));
      await page.click('#files-delete');
      await page.waitForSelector('#dlg-confirm[open]');
      await page.click('#dlg-confirm button[value=ok]');
      await waitFor(() => !fs.existsSync(path.join(repo, 'src', 'novo.ts')), 5000, 'apagar o arquivo');
      await page.waitForFunction((sel) => !document.querySelector(sel), {}, node('src/novo.ts'));
    });

    it('mostra os arquivos de outra branch, só leitura, sem trocar a branch da pasta', async () => {
      await page.select('#files-ref', 'feat/y');
      // Na branch, a árvore é só leitura: os botões de criar ficam desligados.
      await page.waitForSelector('#files-new-file[disabled]');
      await page.click(node('README.md'));
      // Markdown abre formatado; na branch, o botão mostra o texto (só leitura).
      await page.waitForFunction(() => document.querySelector('#files-preview:not([hidden]) h1')?.textContent === 'teste');
      expect(await page.$eval('#files-read-btn', (e) => e.textContent)).toBe('Ver o texto');
      await page.click('#files-read-btn');
      await waitFor(async () => (await editorText()).includes('da branch feat/y'), 5000, 'o README da feat/y');
      expect(await page.$eval('#files-note', (e) => e.textContent)).toContain('só leitura');
      expect(await page.$eval('#files-save', (e) => (e as HTMLElement).hidden)).toBe(true);
      // O git do Windows grava com \r\n o que vem do checkout.
      expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8').replace(/\r\n/g, '\n')).toBe('# teste\n');
      await page.select('#files-ref', '');
      await page.waitForSelector('#files-new-file:not([disabled])');
    });

    it('markdown abre formatado para ler: títulos, tabela, tarefas e links; HTML perigoso não roda; "Editar" volta ao texto', async () => {
      fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
      fs.writeFileSync(
        path.join(repo, 'docs', 'guia.md'),
        [
          '# Guia do projeto',
          '',
          'Veja a [seção](#como-rodar) e o [readme](../README.md).',
          '',
          '## Como rodar',
          '',
          '| Comando | Faz |',
          '| --- | --- |',
          '| `npm test` | testa |',
          '',
          '- [x] pronto',
          '- [ ] falta',
          '',
          '<script>window.__mdXss = 1</script><img src="x.png" onerror="window.__mdXss = 2" alt="diagrama">',
          '',
          '[ruim](javascript:window.__mdXss=3)',
        ].join('\n'),
      );
      await page.click('#files-reload');
      await (await page.waitForSelector(node('docs')))!.click();
      await (await page.waitForSelector(node('docs/guia.md')))!.click();
      await page.waitForSelector('#files-preview:not([hidden]) h1#guia-do-projeto');
      expect(await page.$eval('#files-editor', (e) => (e as HTMLElement).hidden)).toBe(true);
      expect(await page.$$eval('#files-preview table td', (els) => els.map((e) => e.textContent))).toEqual(['npm test', 'testa']);
      expect(await page.$$eval('#files-preview input[type=checkbox]', (els) => els.map((e) => (e as HTMLInputElement).checked))).toEqual([true, false]);
      // Imagem do projeto vira o texto alternativo; script e onerror não existem nem rodam.
      expect(await page.$eval('#files-preview', (e) => e.textContent)).toContain('🖼 diagrama');
      expect(await page.$('#files-preview script, #files-preview [onerror]')).toBeNull();
      // O link javascript: perde o destino (sobra o texto).
      expect(await page.$('#files-preview a[href^="javascript"]')).toBeNull();
      expect(await page.$eval('#files-preview', (e) => e.textContent)).toContain('ruim');
      expect(await page.evaluate(() => (window as unknown as { __mdXss?: number }).__mdXss)).toBeUndefined();
      // "Editar": o texto no editor; "Ler" volta.
      expect(await page.$eval('#files-read-btn', (e) => e.textContent)).toBe('Editar');
      await page.click('#files-read-btn');
      await waitFor(async () => (await editorText()).includes('# Guia do projeto'), 5000, 'o markdown no editor');
      await page.click('#files-read-btn');
      await page.waitForSelector('#files-preview:not([hidden]) h2#como-rodar');
      // Link para outro arquivo do projeto abre ele no explorador, também formatado.
      await page.click('#files-preview a[href="../README.md"]');
      await page.waitForFunction(() => document.querySelector('#files-path')?.textContent === 'README.md');
      await page.waitForSelector('#files-preview:not([hidden]) h1#teste');
      fs.rmSync(path.join(repo, 'docs'), { recursive: true });
      await page.click('#files-reload');
    });

    it('histórico: commits da branch, o que um commit mudou e a comparação com outra branch', async () => {
      await page.click('#files-modes button[data-mode="history"]');
      await page.waitForSelector('#hist-pane:not([hidden]) .commit-row');
      const subjects = await page.$$eval('#hist-list .commit-row .subj', (els) => els.map((e) => e.textContent));
      expect(subjects).toEqual(['adiciona app', 'primeiro commit']);

      await page.click('#hist-list .commit-row');
      await (await page.waitForSelector('#hist-list button.file[data-path="src/app.ts"]'))!.click();
      await page.waitForSelector('#files-diff:not([hidden]) .monaco-diff-editor');
      expect(await page.$eval('#files-note', (e) => e.textContent)).toMatch(/^commit /);

      await page.select('#hist-compare', 'feat/y');
      await page.waitForFunction(() => document.querySelector('#hist-list')?.textContent?.includes('1 commit que'));
      await page.click('#hist-list button.file[data-path="README.md"]');
      await page.waitForFunction(() => document.querySelector('#files-note')?.textContent === 'main → feat/y');
      await page.waitForFunction(() => document.querySelector('#files-diff .editor.modified .view-lines')?.textContent?.replace(/\u00a0/g, ' ').includes('da branch feat/y'));

    });

    it('modo Git: o painel de git da lateral entra no explorador, e o diff abre na área principal', async () => {
      fs.writeFileSync(path.join(repo, 'README.md'), '# teste\nmudou no modo git\n');
      await page.click('#files-modes button[data-mode="git"]');
      await page.waitForSelector('#git-pane:not([hidden]) #git .branch');
      // A lista vem da atualização ao entrar no modo Git: espera o arquivo aparecer.
      await page.waitForSelector('#git-pane button.file[data-path="README.md"]');
      await page.click('#git-pane button.file[data-path="README.md"]');
      await page.waitForSelector('#git-main #diff-view:not([hidden]) .dl.add');
      expect(await page.$$eval('#diff-view .dl.add .code', (els) => els.map((e) => e.textContent))).toContain('+ mudou no modo git');
      // Esc fecha só o diff: o explorador continua, no modo Git.
      await page.keyboard.press('Escape');
      await page.waitForSelector('#diff-view[hidden]');
      expect(await page.$eval('#files-view', (e) => (e as HTMLElement).hidden)).toBe(false);
      await page.waitForFunction(() => getComputedStyle(document.querySelector('#git-main .git-empty')!).display !== 'none');

      // O × da aba fecha o explorador; o diff volta para o lugar do terminal, e o git fica no explorador.
      await page.click('#tabs .tab.files .close');
      await page.waitForSelector('#files-view[hidden]');
      expect(await page.$('#tabs .tab.files')).toBeNull();
      expect(await page.$('#git-pane #git')).not.toBeNull();
      expect(await page.$eval('#diff-view', (e) => e.parentElement?.classList.contains('terminal-pane'))).toBe(true);
      fs.writeFileSync(path.join(repo, 'README.md'), '# teste\n');
    });
  });

  it('sala com vários projetos: escolhe o projeto, contrata nele e edita as fichas', async () => {
    const root = tempDir('e2e-saff');
    for (const name of ['ms-arquivos', 'ms-sales']) fs.renameSync(makeRepo(name), path.join(root, name));
    const { data: room } = await api('POST', '/api/rooms', { path: root, name: 'SAFF' });
    const head = `#directory .dir-room-head[data-room="${room.id}"]`;
    await page.waitForSelector(head);
    await clickNow(head);
    await page.waitForFunction(() => document.querySelector('.room-title')?.textContent === 'SAFF');
    // Os projetos aparecem como opções; o escolhido é o que o git mostra.
    const chips = await page.$$eval('.room-projects .chip', (els) => els.map((e) => e.textContent));
    expect(chips).toEqual(['ms-arquivos', 'ms-sales']);
    await page.click('.room-projects .chip:nth-child(2)');
    await page.waitForFunction(() => document.querySelector('.room-projects .chip.active')?.textContent === 'ms-sales');
    await page.waitForFunction((p) => document.querySelector('.room-path')?.textContent === p, {}, path.join(root, 'ms-sales'));
    // O explorador (e o git dele) abre no projeto escolhido.
    await openGit();
    expect(await page.$eval('#tabs .tab.files', (e) => e.getAttribute('title'))).toContain('ms-sales');
    await closeExplorer();

    // Contratar já vem com o projeto escolhido.
    const before = new Set(agents().map((a) => a.id));
    await page.click('#tab-actions [title="Contratar agente"]');
    await page.waitForSelector('#dlg-agent[open]');
    expect(await page.$eval('#agent-project', (e) => (e as HTMLSelectElement).selectedOptions[0].textContent)).toBe('ms-sales');
    await page.type('#dlg-agent input[name=name]', 'Saulo');
    await page.keyboard.press('Enter');
    const a = await waitFor(() => agents().find((x) => !before.has(x.id)), 5000, 'agente novo');
    expect(a.cwd).toBe(path.join(root, 'ms-sales'));
    // As instruções vão inteiras para o arquivo do prompt; na tela, o Claude falso as imprime numa
    // linha só, que já passa da altura do terminal (o começo rola para fora da área visível).
    const promptFile = path.join(process.env.AI_OFFICE_DATA!, 'salas', room.id, `prompt-${a.id}.md`);
    await waitFor(() => fs.existsSync(promptFile) && fs.readFileSync(promptFile, 'utf8').includes('Você trabalha no projeto **ms-sales**'), 5000, 'instruções do projeto ms-sales');
    await waitScreen('**ms-sales** (o seu)');
    // O quadro da sala mostra quem está em cada projeto e no que está trabalhando; a aba diz o projeto.
    await waitStatus(a.id, 'idle');
    await typeInTerminal('prompt revisar o contrato de vendas');
    await waitStatus(a.id, 'done');
    await page.waitForFunction(
      () => [...document.querySelectorAll('#squad-list .squad-row')].some((r) => r.textContent?.includes('Saulo') && r.textContent.includes('revisar o contrato de vendas')),
    );
    expect(await page.$eval('#squad-list .squad-project', (e) => e.textContent)).toBe('ms-sales');
    expect(await page.$eval(`#tabs .tab[data-id="${a.id}"] .tab-project`, (e) => e.textContent)).toBe('ms-sales');

    // Fichas e resumo do sistema pelo diálogo de projetos.
    await page.click('#room-info [data-act=projects]');
    await page.waitForSelector('#dlg-projects[open] .project-row');
    await page.type('#projects-brief', 'arquivos depois sales');
    // O nome da sala se edita no mesmo diálogo.
    expect(await page.$eval('#projects-room-name', (e) => (e as HTMLInputElement).value)).toBe('SAFF');
    await page.$eval('#projects-room-name', (e) => ((e as HTMLInputElement).value = ''));
    await page.type('#projects-room-name', 'SAFF Faturamento');
    // O 📁 abre o seletor de pastas já na raiz da sala (o seletor nativo é trocado por uma resposta pronta).
    await page.evaluate((picked) => {
      const real = window.fetch;
      (window as any).__pickStart = undefined;
      window.fetch = async (url, init) => {
        if (String(url).includes('/api/pick-folder')) {
          (window as any).__pickStart = JSON.parse(String(init?.body)).start;
          return new Response(JSON.stringify({ path: picked }), { headers: { 'content-type': 'application/json' } });
        }
        return real(url, init);
      };
    }, path.join(root, 'ms-sales', 'sub'));
    await page.click('#btn-project-browse');
    await page.waitForFunction(() => (document.querySelector('#project-new-path') as HTMLInputElement).value !== '');
    expect(await page.evaluate(() => (window as any).__pickStart)).toBe(root);
    expect(await page.$eval('#project-new-path', (e) => (e as HTMLInputElement).value)).toBe(path.join('ms-sales', 'sub'));
    await page.$eval('#project-new-path', (e) => ((e as HTMLInputElement).value = ''));
    const summary = '#projects-list .project-row:first-child .project-summary';
    await page.$eval(summary, (e) => ((e as HTMLTextAreaElement).value = ''));
    await page.type(summary, 'Valida os arquivos de venda.');
    await page.click('#dlg-projects button[value=ok]');
    await page.waitForFunction(() => !document.querySelector('#dlg-projects[open]'));
    await waitFor(() => store.rooms.get(room.id)?.brief === 'arquivos depois sales', 3000, 'resumo salvo');
    expect(store.rooms.get(room.id)!.projects![0]).toMatchObject({ summary: 'Valida os arquivos de venda.', summaryEdited: true });
    expect(store.rooms.get(room.id)!.name).toBe('SAFF Faturamento');
    await page.waitForFunction(() => document.querySelector('.room-title')?.textContent === 'SAFF Faturamento');
    await page.reload();
  });

  it('modelos: o painel da direita troca os modelos do projeto e avisa quem precisa retomar', async () => {
    const room = [...store.rooms.values()].find((r) => r.name === 'SAFF Faturamento')!;
    const saulo = byName('Saulo')!;
    const head = `#directory .dir-room-head[data-room="${room.id}"]`;
    await clickNow(head);
    await clickNow(`#tabs .tab[data-id="${saulo.id}"]`);
    await page.waitForSelector('#models-panel:not([hidden])');
    expect(await page.$eval('#models-project', (e) => e.textContent)).toBe('· ms-sales');
    expect(await page.$eval('#models-form input[value=padrao]', (e) => (e as HTMLInputElement).checked)).toBe(true);
    expect(await page.$$eval('#model-choice-model optgroup', (groups) =>
      groups.map((group) => [group.label, group.disabled]),
    )).toEqual([['Anthropic', false], ['OpenAI', false], ['Google · Antigravity', false]]);
    await page.click('#models-form input[value=duplo]');
    await page.select('#model-choice-reasoning', 'claude-opus-5-6');
    await page.select('#model-choice-execution', 'claude-sonnet-5-6');
    await page.click('#models-form button[type=submit]');
    await waitFor(() => store.rooms.get(room.id)!.projects![1].models?.mode === 'duplo', 3000, 'modelos salvos');
    expect(store.rooms.get(room.id)!.projects![1].models).toEqual({ mode: 'duplo', reasoning: 'claude-opus-5-6', execution: 'claude-sonnet-5-6' });
    // O Saulo abriu no padrão da conta: a troca vale quando ele retomar.
    await page.waitForFunction(() => document.querySelector('#models-stale:not([hidden])')?.textContent?.includes('Saulo'));
    // Nome que não é de modelo: o servidor recusa e a mensagem aparece.
    await page.click('#models-form input[value=unico]');
    await page.select('#model-choice-model', ':custom');
    await page.type('#models-form input[name=model]', 'opus; ls');
    await page.click('#models-form button[type=submit]');
    await page.waitForFunction(() => document.querySelector('#models-msg')?.textContent?.includes('Modelo inválido'));
  });

  it('consumo: o 📊 abre o painel com a sala, o gráfico e os preços, e a lateral mostra a janela do plano', async () => {
    const room = [...store.rooms.values()].find((r) => r.name === 'SAFF Faturamento')!;
    const sales = room.projects![1];
    const now = Date.now();
    const dir = path.join(process.env.AI_OFFICE_CLAUDE_DIR!, 'projects', `-e2e-uso-${now}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'u.jsonl'), `${transcriptLine({ id: `e2e-${now}`, ts: new Date(now - 60_000).toISOString(), cwd: sales.path, output: 4321, read: 100_000 })}\n`);
    await page.click('#btn-usage');
    await page.waitForSelector('#usage-view:not([hidden])');
    await page.waitForFunction(() => [...document.querySelectorAll('#usage-places tr')].some((r) => r.textContent?.includes('SAFF Faturamento · ms-sales')));
    expect(await page.$$('#usage-chart path.bar')).not.toHaveLength(0);
    expect(await page.$eval('#usage-legend', (e) => e.textContent)).toContain('claude');
    expect(await page.$eval('#usage-professions', (e) => e.textContent)).toContain('Livre . Agente independente');
    expect(await page.$('#usage-models tr[data-model="claude-opus-5-5"] input[name=input]')).not.toBeNull();
    expect(await page.$$eval('#usage-models tr[data-model="claude-opus-5-6"] input', (inputs) => inputs.slice(0, 2).map((i) => (i as HTMLInputElement).value))).toEqual(['4', '20']);
    const openAIPrice = await page.$$eval('#usage-models tr[data-model="gpt-6.2-sol"] input', (inputs) =>
      Object.fromEntries(inputs.map((input) => [input.name, Number(input.value)])),
    );
    expect(openAIPrice).toEqual({ input: 2, output: 10, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0.1 });
    const googlePrice = await page.$$eval('#usage-models tr[data-model="gemini-4-neon"] input', (inputs) =>
      Object.fromEntries(inputs.map((input) => [input.name, Number(input.value)])),
    );
    expect(googlePrice).toEqual({ input: 3, output: 15, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0.15 });
    // regressão: trocar de período antes da resposta anterior chegar não deixa o período antigo na tela.
    await page.click('#usage-periods button[data-period="hoje"]');
    await page.click('#usage-periods button[data-period="30d"]');
    await page.waitForFunction(() => document.querySelectorAll('#usage-chart text.axis').length > 3 && !document.querySelector('#usage-status')?.textContent);
    await new Promise((r) => setTimeout(r, 300));
    expect(await page.$$eval('#usage-chart .hit', (els) => els.length)).toBeGreaterThanOrEqual(29);
    // Clicar na linha leva para a sala; Esc fecharia o painel.
    await page.$$eval('#usage-places tr[data-room]', (rows) => (rows.find((r) => r.textContent?.includes('ms-sales')) as HTMLElement).click());
    await page.waitForSelector('#usage-view[hidden]');
    await page.waitForFunction(() => document.querySelector('.room-title')?.textContent === 'SAFF Faturamento');
    await page.click('#btn-usage');
    await page.waitForSelector('#usage-view:not([hidden])');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#usage-view[hidden]');
    // A linha da lateral vem da janela do plano (lida a cada minuto: recarrega para não esperar).
    await page.reload();
    await page.waitForSelector(`#directory .dir-room-head[data-room="${room.id}"]`);
    await clickNow(`#directory .dir-room-head[data-room="${room.id}"]`);
    await page.click('.room-projects .chip:nth-child(2)');
    await page.waitForFunction(() => document.querySelector('#room-usage:not([hidden])')?.textContent?.includes('em ms-sales'));
  });

  it('celular: lista e painel em gavetas, elevador recolhido e teclas de toque no terminal', async () => {
    const saulo = byName('Saulo')!;
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await page.reload();
    await page.waitForSelector('#office canvas');
    const offscreen = (sel: string) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return r.right <= 0 || r.left >= innerWidth; });
    // A barra de cima cabe: o 🔔 e a conexão continuam na tela.
    expect(await page.$eval('#conn', (e) => e.getBoundingClientRect().right <= innerWidth)).toBe(true);
    // Lista de salas: gaveta que o ☰ abre e o fundo escuro fecha.
    expect(await offscreen('#directory')).toBe(true);
    await page.tap('#btn-directory');
    await page.waitForFunction(() => document.querySelector('#directory')!.getBoundingClientRect().left >= 0);
    await page.touchscreen.tap(380, 600);
    // Espera a gaveta terminar de sair (ela desliza) antes de tocar no que estava embaixo.
    await page.waitForFunction(() => document.querySelector('#directory')!.getBoundingClientRect().right <= 0);
    // Painel da direita: gaveta pelo ⇥.
    expect(await offscreen('#sidebar')).toBe(true);
    await page.tap('#btn-sidebar');
    await page.waitForFunction(() => document.body.classList.contains('side-open'));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('#sidebar')!.getBoundingClientRect().left >= innerWidth);
    // Elevador: só o andar atual; tocar nele mostra os outros.
    expect(await page.$$eval('#elevator .floor', (els) => els.filter((e) => getComputedStyle(e).display !== 'none').length)).toBe(1);
    await page.tap('#elevator .floor.current');
    await page.waitForFunction(() => [...document.querySelectorAll('#elevator .floor')].filter((e) => getComputedStyle(e).display !== 'none').length > 1);
    // Escolher um agente pela lista fecha a gaveta e mostra o terminal com as teclas de toque.
    await page.tap('#btn-directory');
    await page.waitForSelector(`#directory .dir-agent`);
    await page.$$eval('#directory .dir-agent', (els, name) => (els.find((e) => e.textContent?.includes(name as string)) as HTMLElement).click(), saulo.name);
    await page.waitForFunction(() => !document.body.classList.contains('dir-open'));
    if (status(saulo.id) === 'exited') await api('POST', `/api/agents/${saulo.id}/resume`);
    await waitFor(() => ['idle', 'done'].includes(status(saulo.id) ?? ''), 10_000, 'Saulo pronto');
    await page.waitForSelector('#term-keys:not([hidden])');
    // Digita o pedido sem Enter e manda o Enter pelo ⏎ da barra.
    await page.focus('.term:not([hidden]) textarea');
    await page.keyboard.type('prompt pelas teclas');
    await page.tap('#term-keys [data-key="enter"]');
    await waitFor(() => store.activity.some((e) => e.agentId === saulo.id && e.text.includes('pelas teclas')), 8000, 'pedido enviado pelo ⏎');
    await page.setViewport({ width: 1400, height: 900 });
    await page.reload();
    await page.waitForSelector('#office canvas');
  });

  it('4K a 100%: a moldura e a letra do terminal crescem; a tela comum fica como está', async () => {
    const zoom = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom').trim());
    expect(await zoom()).toBe('1');
    await page.setViewport({ width: 3840, height: 2160, deviceScaleFactor: 1 });
    await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom').trim() === '1.5');
    expect(await page.$eval('.topbar', (e) => getComputedStyle(e).zoom)).toBe('1.5');
    // A 200% (densidade alta) o sistema já aumenta tudo: sem zoom nosso.
    await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 2 });
    expect(await zoom()).toBe('1');
    await page.setViewport({ width: 1400, height: 900 });
  });

  it('pedido do agente: o cartão aparece em cima do terminal, e Permitir responde o Claude', async () => {
    const ana = byName('Ana')!;
    const room = store.rooms.get(ana.roomId)!;
    await clickNow(`#directory .dir-room-head[data-room="${room.id}"]`).catch(() => undefined);
    await clickNow(`#tabs .tab[data-id="${ana.id}"]`);
    if (status(ana.id) === 'exited') await api('POST', `/api/agents/${ana.id}/resume`);
    await waitFor(() => ['idle', 'done'].includes(status(ana.id) ?? ''), 10_000, 'Ana pronta');
    await typeInTerminal('pedir');
    await page.waitForSelector('#request-card:not([hidden]) [data-act="always"]');
    expect(await page.$eval('#request-card .req-cmd', (e) => e.textContent)).toBe('Bash: npm test');
    await page.click('#request-card [data-act="allow"]');
    await waitScreen('decisao={"behavior":"allow"}');
    await page.waitForSelector('#request-card[hidden]');
  });

  it('📊: as abas Meu dia e Relatório, e os detalhes do agente na lateral', async () => {
    const ana = byName('Ana')!;
    await clickNow(`#tabs .tab[data-id="${ana.id}"]`);
    await page.waitForSelector('#agent-details:not([hidden]) h3');
    expect(await page.$eval('#agent-details h3', (e) => e.textContent)).toContain('Ana');
    await page.waitForFunction(() => document.querySelector('#agent-details')?.textContent?.includes('Sessão'));
    await page.click('#btn-usage');
    await page.click('#usage-tabs button[data-tab="dia"]');
    await page.waitForSelector('#usage-dia:not([hidden]) .hours');
    expect(await page.$eval('#day-date', (e) => (e as HTMLInputElement).hidden)).toBe(false);
    await page.click('#usage-tabs button[data-tab="relatorio"]');
    await page.waitForFunction(() => document.querySelector('#usage-relatorio .card.report'));
    await page.click('#usage-tabs button[data-tab="consumo"]');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#usage-view[hidden]');
  });

  it('multi-telas: uma tela por sala, até 4, 📌 fixa, a sala nova troca a tela sem pin mais antiga', async () => {
    const made: Agent[] = [];
    for (const n of [1, 2, 3, 4, 5]) {
      const { data: room } = await api('POST', '/api/rooms', { path: makeRepo(`e2e-multi-${n}`), name: `Multi ${n}` });
      made.push((await api<Agent>('POST', '/api/agents', { roomId: room.id, name: `Tela${n}` })).data);
    }
    const [a1, a2, a3, a4, a5] = made;
    const b1 = (await api<Agent>('POST', '/api/agents', { roomId: a1.roomId, name: 'Tela1b' })).data;
    await page.goto(BASE);
    await page.waitForSelector('#office canvas');
    await clickNow('#btn-grid');
    await page.waitForSelector('body.multi');
    expect(await page.$eval('#office', (el) => getComputedStyle(el).display)).toBe('none');
    /** As telas à vista, na ordem da grade. */
    const panes = () =>
      page.$$eval('#terminals.grid > .term:not([hidden])', (els) =>
        els.sort((x, y) => Number((x as HTMLElement).style.order) - Number((y as HTMLElement).style.order)).map((e) => (e as HTMLElement).dataset.id),
      );
    const open = async (a: Agent, expected: (string | undefined)[], via = `#dir-tree .dir-agent[data-agent="${a.id}"]`) => {
      await clickNow(via);
      await waitFor(async () => JSON.stringify(await panes()) === JSON.stringify(expected), 5000, `telas ${expected.join(',')} (estão ${(await panes()).join(',')})`);
    };
    // Começa com o terminal que estava selecionado; fecha para partir do zero.
    for (const id of await panes()) await clickNow(`#terminals .term[data-id="${id}"] .term-head .close`);
    await open(a1, [a1.id]);
    await open(a2, [a1.id, a2.id]);
    expect(await page.$eval('#terminals', (el) => el.className)).toContain('g-2');
    await open(a3, [a1.id, a2.id, a3.id]);
    // Com 3, a de baixo ocupa a largura toda.
    expect(await page.$eval(`#terminals .term[data-id="${a3.id}"]`, (el) => el.classList.contains('wide'))).toBe(true);
    await open(a4, [a1.id, a2.id, a3.id, a4.id]);
    // Agentes e terminais da mesma sala dividem a tela dela: trocar entre eles não abre outra.
    // (Pelas abas da sala, que é por onde se abre um terminal.)
    const sh = (await api<Agent>('POST', '/api/shells', { roomId: a4.roomId })).data;
    await page.waitForSelector(`#tabs .tab[data-id="${sh.id}"]`);
    await open(sh, [a1.id, a2.id, a3.id, sh.id], `#tabs .tab[data-id="${sh.id}"]`);
    await open(a4, [a1.id, a2.id, a3.id, a4.id], `#tabs .tab[data-id="${a4.id}"]`);
    expect(await page.$eval(`#terminals .term[data-id="${a1.id}"] .term-head`, (el) => el.textContent)).toContain('Tela1');
    await clickNow(`#terminals .term[data-id="${a1.id}"] .term-head .pin`);
    await page.waitForSelector(`#terminals .term[data-id="${a1.id}"] .term-head .pin.on`);
    // Mesma sala da tela com pin: não troca ela; entra no lugar da sem pin mais antiga (a 2).
    await open(b1, [a1.id, b1.id, a3.id, a4.id]);
    await open(a5, [a1.id, b1.id, a5.id, a4.id]);
    // Clicar numa tela seleciona o agente dela.
    await page.click(`#terminals .term[data-id="${a4.id}"] .term-head .name`);
    await page.waitForSelector(`#terminals .term[data-id="${a4.id}"].focused`);
    await clickNow(`#terminals .term[data-id="${a5.id}"] .term-head .close`);
    await waitFor(async () => (await panes()).length === 3, 5000, '3 telas');
    // Desligada: volta o escritório e um terminal só.
    await clickNow('#btn-grid');
    await page.waitForFunction(() => !document.body.classList.contains('multi'));
    expect(await page.$$eval('#terminals > .term:not([hidden])', (els) => els.length)).toBe(1);
    expect(await page.$eval('#office', (el) => getComputedStyle(el).display)).not.toBe('none');
  }, 40_000);

  it('a página não tem erros de JavaScript', async () => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.reload();
    await page.waitForSelector('#office canvas');
    await new Promise((r) => setTimeout(r, 500));
    expect(errors).toEqual([]);
  });
});
