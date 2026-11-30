// Leitura de markdown no explorador: o texto vira HTML (GFM: tabelas, listas de tarefas, código)
// e passa pelo DOMPurify, porque o arquivo pode ter HTML qualquer e esta página dá acesso a shell.
// Imagens de dentro do projeto não são servidas: viram o texto alternativo.

import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { headingSlug } from './logic.ts';

export function renderMarkdown(el: HTMLElement, source: string) {
  const html = marked.parse(source, { gfm: true, async: false }) as string;
  el.innerHTML = DOMPurify.sanitize(html, { FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed'], FORBID_ATTR: ['style'] });
  // Âncoras nos títulos, como no GitHub (os links "#secao" do próprio arquivo).
  const used = new Map<string, number>();
  for (const h of el.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')) {
    const base = headingSlug(h.textContent ?? '');
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    h.id = n ? `${base}-${n}` : base;
  }
  for (const img of el.querySelectorAll<HTMLImageElement>('img')) {
    const src = img.getAttribute('src') ?? '';
    if (/^https:\/\//i.test(src)) {
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      continue;
    }
    const alt = document.createElement('span');
    alt.className = 'md-img-alt';
    alt.textContent = `🖼 ${img.alt || src}`;
    img.replaceWith(alt);
  }
  for (const box of el.querySelectorAll<HTMLInputElement>('input')) box.disabled = true;
}
