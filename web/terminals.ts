// Um xterm por agente, criado na primeira vez que ele é aberto e mantido em memória.

import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

interface Term {
  term: Terminal;
  fit: FitAddon;
  /** A moldura: o cabeçalho (só na multi-telas) e o terminal. */
  el: HTMLElement;
  head: HTMLElement;
  /** Até o replay chegar, a saída ao vivo já está contida nele e é descartada. */
  ready: boolean;
}

const THEME = {
  background: '#16161e',
  foreground: '#c0caf5',
  cursor: '#c0caf5',
  selectionBackground: '#33467c',
  black: '#15161e',
  red: '#f7768e',
  green: '#9ece6a',
  yellow: '#e0af68',
  blue: '#7aa2f7',
  magenta: '#bb9af7',
  cyan: '#7dcfff',
  white: '#a9b1d6',
  brightBlack: '#414868',
  brightRed: '#f7768e',
  brightGreen: '#9ece6a',
  brightYellow: '#e0af68',
  brightBlue: '#7aa2f7',
  brightMagenta: '#bb9af7',
  brightCyan: '#7dcfff',
  brightWhite: '#c0caf5',
};

export interface TerminalIO {
  attach(id: string): void;
  input(id: string, data: string): void;
  /** Tecla ou colagem feita por você (não conta respostas automáticas do terminal). */
  userActivity(id: string): void;
  resize(id: string, cols: number, rows: number): void;
  /** Clique numa tela da multi-telas: ela vira a selecionada. */
  focus?(id: string): void;
}

export class Terminals {
  private terms = new Map<string, Term>();
  private active?: string;
  /** Multi-telas: os terminais à vista, na ordem da grade. undefined = um terminal só. */
  private grid?: string[];

  constructor(private host: HTMLElement, private io: TerminalIO) {
    new ResizeObserver(() => this.fitVisible()).observe(host);
  }

  show(id: string) {
    let t = this.terms.get(id);
    if (!t) t = this.create(id);
    if (this.grid?.includes(id)) {
      for (const [key, other] of this.terms) other.el.classList.toggle('focused', key === id);
    } else {
      for (const [key, other] of this.terms) other.el.hidden = key !== id;
    }
    this.active = id;
    requestAnimationFrame(() => {
      this.fitVisible();
      t.term.focus();
    });
  }

  /**
   * Multi-telas: até 4 terminais lado a lado (2: um em cima do outro; 3: dois em cima e um
   * embaixo; 4: dois e dois). undefined volta a um terminal só, o selecionado.
   */
  setGrid(ids: string[] | undefined) {
    this.grid = ids;
    this.host.classList.toggle('grid', !!ids);
    for (let n = 1; n <= 4; n++) this.host.classList.toggle(`g-${n}`, ids?.length === n);
    if (ids) {
      for (const id of ids) if (!this.terms.has(id)) this.create(id);
      for (const [key, t] of this.terms) {
        const at = ids.indexOf(key);
        t.el.hidden = at < 0;
        t.el.style.order = String(at);
        // Com 3, a de baixo ocupa a largura toda.
        t.el.classList.toggle('wide', ids.length === 3 && at === 2);
        t.el.classList.toggle('focused', key === this.active);
      }
    } else {
      for (const [key, t] of this.terms) {
        t.el.hidden = key !== this.active;
        t.el.style.order = '';
        t.el.classList.remove('focused', 'wide');
      }
    }
    requestAnimationFrame(() => this.fitVisible());
  }

  /** Cabeçalho da tela de um agente na multi-telas (quem preenche é a página). */
  head(id: string): HTMLElement | undefined {
    return this.terms.get(id)?.head;
  }

  /** A escala da tela mudou (janela levada para o monitor 4K, por exemplo): letra nova em todos. */
  setFontSize(size: number) {
    for (const t of this.terms.values()) t.term.options.fontSize = size;
    this.fitVisible();
  }

  hideAll() {
    this.active = undefined;
    // Na multi-telas as telas continuam à vista; só nenhuma fica selecionada.
    for (const t of this.terms.values()) {
      if (this.grid) t.el.classList.remove('focused');
      else t.el.hidden = true;
    }
  }

  private create(id: string): Term {
    const el = document.createElement('div');
    el.className = 'term';
    el.dataset.id = id;
    el.hidden = true;
    const head = document.createElement('div');
    head.className = 'term-head';
    const body = document.createElement('div');
    body.className = 'term-body';
    el.append(head, body);
    el.addEventListener('pointerdown', () => {
      if (this.grid && this.active !== id) this.io.focus?.(id);
    });
    this.host.appendChild(el);
    const term = new Terminal({
      fontFamily: '"JetBrains Mono", "Cascadia Code", "Fira Code", Menlo, Consolas, monospace',
      fontSize: uiFontSize(),
      lineHeight: 1.15,
      scrollback: 10_000,
      theme: THEME,
      allowProposedApi: true,
      macOptionIsMeta: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(body);
    term.onData((data) => this.io.input(id, data));
    term.onKey(() => this.io.userActivity(id));
    term.textarea?.addEventListener('paste', () => this.io.userActivity(id));
    term.onResize(({ cols, rows }) => this.io.resize(id, cols, rows));
    // Ctrl+Shift+C / Ctrl+Shift+V como em terminais Linux; Ctrl+C continua indo para o Claude.
    // Ctrl+Shift+V já é o "colar" do navegador: o xterm só não pode tratar a tecla. Ler a área de
    // transferência aqui também colava tudo duas vezes.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown' || !e.ctrlKey || !e.shiftKey) return true;
      if (e.code === 'KeyC') {
        navigator.clipboard.writeText(term.getSelection());
        return false;
      }
      return e.code !== 'KeyV';
    });

    const t: Term = { term, fit, el, head, ready: false };
    this.terms.set(id, t);
    this.io.attach(id);
    return t;
  }

  replay(id: string, data: string) {
    const t = this.terms.get(id);
    if (!t) return;
    t.term.reset();
    t.term.write(data);
    t.ready = true;
    if (id === this.active || this.grid?.includes(id)) this.fit(id, true);
  }

  output(id: string, data: string) {
    const t = this.terms.get(id);
    if (t?.ready) t.term.write(data);
  }

  /** Depois de reconectar ao servidor: pede o histórico de novo para todos. */
  reattachAll() {
    for (const [id, t] of this.terms) {
      t.ready = false;
      this.io.attach(id);
    }
  }

  remove(id: string) {
    const t = this.terms.get(id);
    if (!t) return;
    t.term.dispose();
    t.el.remove();
    this.terms.delete(id);
    if (this.active === id) this.active = undefined;
  }

  private fitVisible() {
    for (const id of this.grid ?? (this.active ? [this.active] : [])) this.fit(id);
  }

  private fit(id: string, forceResize = false) {
    const t = this.terms.get(id);
    if (!t || t.el.hidden || !t.el.clientWidth) return;
    const before = `${t.term.cols}x${t.term.rows}`;
    t.fit.fit();
    // O PTY tem um só tamanho; quem estiver olhando define.
    if (forceResize || before === `${t.term.cols}x${t.term.rows}`) {
      this.io.resize(id, t.term.cols, t.term.rows);
    }
  }
}

/**
 * Tamanho da letra dos terminais e do editor: 13 px vezes a escala da interface (--ui-zoom, que
 * o styles.css aumenta em telas altas com pouca densidade, como um 4K a 100%).
 */
export function uiFontSize(): number {
  const zoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
  return Math.round(13 * zoom);
}
