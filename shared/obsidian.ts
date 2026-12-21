// Ponte ai-memory ⇄ Obsidian, a parte pura (testada sem disco nem servidor).
//
// No vault ficam duas pastas:
//  - `ai-memory/`: espelho da memória de todos os projetos, gerado pelo escritório (só leitura;
//    é refeito a cada sincronização). Uma nota-índice por projeto, uma por dia na linha do
//    tempo e uma de início ligando tudo, para o grafo do Obsidian mostrar o palácio.
//  - `Minhas notas/`: o que você escreve no Obsidian. Vai para o ai-memory: a subpasta com o
//    nome de um projeto vai para ele (em `obsidian/...`); o resto, para o projeto `obsidian`.

export const MIRROR_DIR = 'ai-memory';
export const NOTES_DIR = 'Minhas notas';
/** Marca no frontmatter das notas geradas: só elas são apagadas ou sobrescritas. */
export const GENERATED_KEY = 'gerado';
export const GENERATED_VALUE = 'ai-office';
/** Tag das páginas que vieram de "Minhas notas" (não voltam para o espelho). */
export const NOTE_TAG = 'obsidian-nota';
export const NOTES_PROJECT = 'obsidian';
export const TIMELINE_DIR = 'Linha do tempo';
export const HOME_NOTE = 'Início';

export interface ObsidianStatus {
  enabled: boolean;
  /** Pasta do vault (absoluta). Vazia = ainda não escolhida. */
  vault: string;
  /** Sincronizando agora. */
  syncing: boolean;
  lastSync?: number;
  /** Última sincronização: notas no espelho e notas suas guardadas no ai-memory. */
  mirrored?: number;
  notes?: number;
  error?: string;
  /** Sobe a cada mudança: a interface fica com o mais novo (HTTP e WebSocket chegam fora de ordem). */
  rev: number;
}

// ---------- frontmatter ----------

export type Front = Record<string, string | string[]>;

/**
 * Frontmatter YAML simples: `chave: valor`, listas com `- item` (ou `[a, b]`) e um nível de
 * aninhamento (`generated:` + `  at: ...` vira `generated.at`). O resto é ignorado.
 */
export function parseFront(text: string): { front: Front; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { front: {}, body: text };
  const front: Front = {};
  let parent: string | undefined;
  let list: string | undefined;
  for (const line of m[1].split(/\r?\n/)) {
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && list) {
      const cur = front[list];
      const v = unquote(item[1]);
      if (Array.isArray(cur)) cur.push(v);
      continue;
    }
    const kv = /^(\s*)([^\s:#][^:]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const nested = kv[1].length > 0;
    const key = nested && parent ? `${parent}.${kv[2].trim()}` : kv[2].trim();
    if (!nested) parent = kv[2].trim();
    const value = kv[3].trim();
    list = undefined;
    if (value === '') {
      front[key] = [];
      list = key;
    } else if (value.startsWith('[') && value.endsWith(']')) {
      front[key] = value.slice(1, -1).split(',').map((s) => unquote(s.trim())).filter(Boolean);
    } else front[key] = unquote(value);
  }
  // Chave sem valor que não virou lista (era um mapa): sai.
  for (const [k, v] of Object.entries(front)) if (Array.isArray(v) && !v.length && Object.keys(front).some((x) => x.startsWith(`${k}.`))) delete front[k];
  return { front, body: text.slice(m[0].length) };
}

function unquote(s: string): string {
  return /^(['"]).*\1$/.test(s) ? s.slice(1, -1) : s;
}

const str = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const list = (v: string | string[] | undefined) => (Array.isArray(v) ? v : v ? [v] : []);
const yamlStr = (s: string) => JSON.stringify(s);

/** Tag que o Obsidian aceita: sem espaços nem pontuação (fora `-`, `_` e `/`). */
export function tagName(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}_/-]+/gu, '-').replace(/^-+|-+$/g, '').toLowerCase();
}

/** Nome de pasta/arquivo válido no Windows, no macOS e no Linux. */
export function safeName(s: string): string {
  const clean = s.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').replace(/[. ]+$/, '').trim();
  return clean || 'sem-nome';
}

// ---------- o que vem do ai-memory ----------

export interface MemoryProject {
  workspace: string;
  /** Nome do projeto no ai-memory (é por ele que se grava). */
  name: string;
  /** Nome curto (o da pasta do repositório), quando o ai-memory sabe. */
  short?: string;
  identity?: string;
  pages: MemoryPage[];
}

export interface MemoryPage {
  /** Caminho no projeto, com `/` (ex.: `decisions/foo.md`). */
  path: string;
  text: string;
}

/** Páginas que não vão para o espelho: manifesto, auditoria, registro bruto de eventos. */
export function mirrorable(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  if (!p.endsWith('.md') || p.includes('..')) return false;
  if (p === '_meta.md' || p.startsWith('_lint/') || p.startsWith('_prompts/')) return false;
  return !/^log-\d{4}-\d{2}\.md$/.test(p);
}

/** Pasta de cada projeto no vault: o nome curto, sem repetir (o mesmo nome em dois workspaces). */
export function projectFolders(projects: Pick<MemoryProject, 'workspace' | 'name' | 'short'>[]): Map<MemoryProject, string> {
  const out = new Map<MemoryProject, string>();
  const used = new Set<string>();
  for (const p of projects) {
    let name = safeName(p.short || p.name);
    if (used.has(name.toLowerCase())) name = safeName(`${p.short || p.name} (${p.workspace})`);
    for (let i = 2; used.has(name.toLowerCase()); i++) name = safeName(`${p.short || p.name} ${i}`);
    used.add(name.toLowerCase());
    out.set(p as MemoryProject, name);
  }
  return out;
}

const SECTIONS: [string, string][] = [
  ['decisions', 'Decisões'],
  ['gotchas', 'Armadilhas'],
  ['procedures', 'Procedimentos'],
  ['concepts', 'Conceitos'],
  ['_rules', 'Regras'],
  ['notes', 'Notas'],
  ['profile', 'Perfil'],
  ['sessions', 'Sessões'],
];

function sectionOf(path: string): string {
  const top = path.split('/')[0];
  return SECTIONS.find(([dir]) => dir === top)?.[1] ?? (path.includes('/') ? top : 'Outras');
}

/** Data da página (AAAA-MM-DD): fim da sessão, quando foi gerada ou atualizada. */
export function pageDate(front: Front, body: string): string | undefined {
  const ended = /\*\*ended_at:\*\*\s*(\d{4}-\d{2}-\d{2})/.exec(body)?.[1];
  const raw = ended ?? str(front['generated.at']) ?? str(front.updated) ?? str(front.date) ?? str(front.created);
  return raw && /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : undefined;
}

function titleOf(front: Front, body: string, path: string): string {
  return str(front.title) || /^#\s+(.+)$/m.exec(body)?.[1]?.trim() || path.split('/').pop()!.replace(/\.md$/, '');
}

const noteLink = (vaultPath: string, label?: string) => {
  const target = vaultPath.replace(/\.md$/, '');
  return label ? `[[${target}|${label.replace(/[|\]\n]/g, ' ')}]]` : `[[${target}]]`;
};

const brDate = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;

export interface MirrorInput {
  projects: MemoryProject[];
  /** Notas suas já guardadas, por projeto do ai-memory: aparecem no índice dele. */
  notesByProject?: Map<string, string[]>;
}

/**
 * O espelho inteiro: caminho no vault (com `/`, dentro de `ai-memory/`) → conteúdo. Cada nota
 * leva o frontmatter com tags, tipo, data e a marca de gerada, e liga ao índice do projeto e
 * ao dia na linha do tempo; os `[[links]]` entre páginas apontam para as notas do espelho.
 */
export function buildMirror({ projects, notesByProject }: MirrorInput): Map<string, string> {
  const files = new Map<string, string>();
  const folders = projectFolders(projects);
  /** `projeto:caminho-sem-.md` → caminho no vault, para reescrever os links. */
  const where = new Map<string, string>();
  for (const p of projects) {
    for (const page of p.pages) if (mirrorable(page.path)) where.set(`${p.name}:${page.path.replace(/\.md$/, '')}`, `${MIRROR_DIR}/${folders.get(p)}/${page.path}`);
  }
  const days = new Map<string, string[]>();
  const summary: { folder: string; name: string; count: number; last?: string }[] = [];

  for (const p of projects) {
    const folder = folders.get(p)!;
    const index = `${MIRROR_DIR}/${folder}/${folder}.md`;
    const bySection = new Map<string, { title: string; vault: string; date?: string }[]>();
    let last: string | undefined;
    let count = 0;
    for (const page of p.pages) {
      if (!mirrorable(page.path)) continue;
      const { front, body } = parseFront(page.text);
      if (list(front.tags).includes(NOTE_TAG)) continue; // veio de "Minhas notas": o original está lá
      const vault = `${MIRROR_DIR}/${folder}/${page.path}`;
      const date = pageDate(front, body);
      const title = titleOf(front, body, page.path);
      const tags = [...new Set(['ai-memory', tagName(folder), ...list(front.tags).map(tagName)].filter(Boolean))];
      const head = [
        '---',
        `tags: [${tags.map(yamlStr).join(', ')}]`,
        ...(str(front.type) ? [`tipo: ${yamlStr(str(front.type)!)}`] : []),
        ...(date ? [`data: ${date}`] : []),
        `projeto: ${yamlStr(p.name)}`,
        `ai-memory: ${yamlStr(page.path)}`,
        `${GENERATED_KEY}: ${GENERATED_VALUE}`,
        '---',
      ].join('\n');
      const foot = `\n\n---\n*Gerado pelo AI Office a partir do ai-memory: não edite aqui (escreva em "${NOTES_DIR}").* Projeto: ${noteLink(index, folder)}${date ? ` · Dia: ${noteLink(`${MIRROR_DIR}/${TIMELINE_DIR}/${date}`, brDate(date))}` : ''}\n`;
      files.set(vault, `${head}\n${rewriteLinks(body, p.name, where).trimEnd()}${foot}`);
      const section = sectionOf(page.path);
      if (!bySection.has(section)) bySection.set(section, []);
      bySection.get(section)!.push({ title, vault, date });
      if (date) {
        if (!days.has(date)) days.set(date, []);
        days.get(date)!.push(`- ${folder}: ${noteLink(vault, title)}`);
        if (!last || date > last) last = date;
      }
      count++;
    }
    const order = [...SECTIONS.map(([, s]) => s), ...[...bySection.keys()].sort()];
    const parts = [
      '---',
      `tags: ["ai-memory", "ai-memory/projeto", ${yamlStr(tagName(folder))}]`,
      `projeto: ${yamlStr(p.name)}`,
      `${GENERATED_KEY}: ${GENERATED_VALUE}`,
      '---',
      `# ${folder}`,
      '',
      `${p.identity ? `\`${p.identity}\` · ` : ''}${count} ${count === 1 ? 'página' : 'páginas'} no ai-memory · ${noteLink(`${MIRROR_DIR}/${HOME_NOTE}`, 'todos os projetos')}`,
    ];
    for (const section of [...new Set(order)]) {
      const items = bySection.get(section);
      if (!items?.length) continue;
      // Sessões: das mais novas para as mais antigas; o resto em ordem alfabética.
      items.sort((a, b) => (section === 'Sessões' ? (b.date ?? '').localeCompare(a.date ?? '') : a.title.localeCompare(b.title, 'pt-BR')));
      parts.push('', `## ${section}`, '', ...items.map((i) => `- ${noteLink(i.vault, i.title)}${i.date ? ` · ${brDate(i.date)}` : ''}`));
    }
    const mine = notesByProject?.get(p.name);
    if (mine?.length) parts.push('', '## Suas notas', '', ...mine.map((n) => `- ${noteLink(n)}`));
    files.set(index, `${parts.join('\n')}\n`);
    summary.push({ folder, name: p.name, count, last });
  }

  for (const [date, items] of days) {
    files.set(
      `${MIRROR_DIR}/${TIMELINE_DIR}/${date}.md`,
      ['---', 'tags: ["ai-memory", "ai-memory/dia"]', `data: ${date}`, `${GENERATED_KEY}: ${GENERATED_VALUE}`, '---', `# ${brDate(date)}`, '', ...items.sort(), ''].join('\n'),
    );
  }
  summary.sort((a, b) => (b.last ?? '').localeCompare(a.last ?? '') || a.folder.localeCompare(b.folder));
  const recentDays = [...days.keys()].sort().reverse().slice(0, 14);
  files.set(
    `${MIRROR_DIR}/${HOME_NOTE}.md`,
    [
      '---',
      'tags: ["ai-memory"]',
      `${GENERATED_KEY}: ${GENERATED_VALUE}`,
      '---',
      '# Memória dos agentes',
      '',
      `Espelho do ai-memory, refeito pelo AI Office a cada sincronização. Para guardar uma ideia sua, escreva em "${NOTES_DIR}".`,
      '',
      '## Projetos',
      '',
      ...summary.map((s) => `- ${noteLink(`${MIRROR_DIR}/${s.folder}/${s.folder}`, s.folder)} · ${s.count} ${s.count === 1 ? 'página' : 'páginas'}${s.last ? ` · ${brDate(s.last)}` : ''}`),
      ...(recentDays.length ? ['', '## Últimos dias', '', ...recentDays.map((d) => `- ${noteLink(`${MIRROR_DIR}/${TIMELINE_DIR}/${d}`, brDate(d))}`)] : []),
      '',
    ].join('\n'),
  );
  return files;
}

/** `[[caminho]]`, `[[projeto:caminho]]` e `[[ws/projeto:caminho|texto]]` → a nota do espelho. */
export function rewriteLinks(body: string, project: string, where: Map<string, string>): string {
  return body.replace(/\[\[([^\]|\n]+)(\|[^\]\n]*)?\]\]/g, (all, target: string, label?: string) => {
    let t = target.trim().replace(/\.md$/, '');
    let proj = project;
    const colon = t.indexOf(':');
    if (colon > 0) {
      proj = t.slice(0, colon).split('/').pop()!;
      t = t.slice(colon + 1);
    }
    const found = where.get(`${proj}:${t}`);
    return found ? `[[${found.replace(/\.md$/, '')}${label ?? `|${t.split('/').pop()}`}]]` : all;
  });
}

// ---------- o que vai para o ai-memory ----------

export interface NoteTarget {
  workspace: string;
  project: string;
  /** Caminho da página no ai-memory. */
  path: string;
}

/** Trecho de caminho aceito no ai-memory: minúsculas, sem acento, `-` no lugar do resto. */
export function slug(s: string): string {
  return (
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '') || 'nota'
  );
}

/**
 * Onde uma nota de "Minhas notas" fica no ai-memory. `rel` é o caminho dentro da pasta, com
 * `/`. A primeira subpasta com o nome (de pasta) de um projeto leva a nota para ele.
 */
export function noteTarget(rel: string, folders: Map<string, { workspace: string; name: string }>, defaultWorkspace = 'default'): NoteTarget | undefined {
  const parts = rel.split('/').filter(Boolean);
  if (!parts.length || !parts[parts.length - 1].toLowerCase().endsWith('.md') || parts.some((p) => p === '..' || p.startsWith('.'))) return undefined;
  const clean = (ps: string[]) => ps.map((p, i) => (i === ps.length - 1 ? `${slug(p.replace(/\.md$/i, ''))}.md` : slug(p))).join('/');
  const project = parts.length > 1 ? folders.get(parts[0].toLowerCase()) : undefined;
  if (project) return { workspace: project.workspace, project: project.name, path: `obsidian/${clean(parts.slice(1))}` };
  return { workspace: defaultWorkspace, project: NOTES_PROJECT, path: `notas/${clean(parts)}` };
}

/** Corpo da página a partir da nota: sem o frontmatter, com um título (`# nome`) se não tiver. */
export function notePage(rel: string, text: string): { body: string; tags: string[] } {
  const { front, body } = parseFront(text);
  const name = rel.split('/').pop()!.replace(/\.md$/i, '');
  const trimmed = body.trim();
  const titled = /^#\s+\S/.test(trimmed) ? trimmed : `# ${name}\n\n${trimmed}`;
  const tags = [...new Set([NOTE_TAG, ...list(front.tags).map(tagName)].filter(Boolean))];
  return { body: `${titled}\n`, tags };
}
