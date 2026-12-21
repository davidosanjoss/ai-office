// Ponte ai-memory ⇄ Obsidian (ver shared/obsidian.ts). Com o botão ligado, a cada minuto:
//  1. as notas de "Minhas notas" que mudaram vão para o ai-memory (pela API MCP dele, com o
//     token local) e as apagadas saem de lá;
//  2. o espelho `ai-memory/` do vault é refeito a partir da pasta de dados do ai-memory (só
//     leitura). Só são sobrescritas ou apagadas as notas com a marca de geradas.
// Nada sai desta máquina: o ai-memory escuta em 127.0.0.1.

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  GENERATED_KEY,
  GENERATED_VALUE,
  MIRROR_DIR,
  NOTES_DIR,
  buildMirror,
  noteTarget,
  notePage,
  parseFront,
  projectFolders,
  type MemoryProject,
  type NoteTarget,
  type ObsidianStatus,
} from '../shared/obsidian.ts';
import { dataDir, memoryUrl } from './memory.ts';
import { DATA_DIR } from './platform.ts';

export const obsidianEvents = new EventEmitter();

const SETTINGS_FILE = () => path.join(DATA_DIR, 'obsidian.json');
const STATE_FILE = () => path.join(DATA_DIR, 'obsidian-state.json');
const INTERVAL_MS = 60_000;

interface Settings {
  enabled: boolean;
  vault: string;
}

interface NoteState {
  hash: string;
  target: NoteTarget;
}

let settings: Settings = loadSettings();
let syncing = false;
let again = false;
let last: Pick<ObsidianStatus, 'lastSync' | 'mirrored' | 'notes' | 'error'> = {};
let timer: NodeJS.Timeout | undefined;

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: unknown) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

function loadSettings(): Settings {
  const s = readJson<Partial<Settings>>(SETTINGS_FILE(), {});
  return { enabled: s.enabled === true, vault: typeof s.vault === 'string' ? s.vault : '' };
}

let rev = 0;

export function obsidianStatus(): ObsidianStatus {
  return { enabled: settings.enabled, vault: settings.vault, syncing, ...last, rev };
}

const emit = () => {
  rev++;
  obsidianEvents.emit('status', obsidianStatus());
};

export class ObsidianError extends Error {}

/** Liga, desliga ou troca a pasta do vault. Ligado com pasta: sincroniza já. */
export function setObsidian(patch: { enabled?: unknown; vault?: unknown }): ObsidianStatus {
  const next = { ...settings };
  if (patch.vault !== undefined) {
    if (typeof patch.vault !== 'string') throw new ObsidianError('Pasta inválida');
    const v = patch.vault.trim();
    if (v && !path.isAbsolute(v)) throw new ObsidianError('Use o caminho completo da pasta do vault');
    if (v && fs.existsSync(v) && !fs.statSync(v).isDirectory()) throw new ObsidianError('Esse caminho é um arquivo, não uma pasta');
    if (v !== next.vault) last = {};
    next.vault = v ? path.resolve(v) : '';
  }
  if (patch.enabled !== undefined) next.enabled = patch.enabled === true;
  if (next.enabled && !next.vault) throw new ObsidianError('Escolha a pasta do vault antes de ligar');
  settings = next;
  writeJson(SETTINGS_FILE(), settings);
  schedule();
  emit();
  if (settings.enabled) void syncObsidian();
  return obsidianStatus();
}

/** Liga o relógio da sincronização (chamado na subida do servidor e a cada mudança). */
export function schedule() {
  if (timer) clearInterval(timer);
  timer = undefined;
  if (!settings.enabled) return;
  timer = setInterval(() => void syncObsidian(), INTERVAL_MS);
  timer.unref();
}

export function stopObsidian() {
  if (timer) clearInterval(timer);
  timer = undefined;
}

// ---------- leitura do ai-memory (arquivos) ----------

function walk(dir: string, rel = '', out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(path.join(dir, e.name), r, out);
    else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(r);
  }
  return out;
}

const meta = (dir: string) => {
  try {
    return parseFront(fs.readFileSync(path.join(dir, '_meta.md'), 'utf8')).front;
  } catch {
    return undefined;
  }
};
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** Projetos da pasta de dados do ai-memory: `wiki/<workspace>/<projeto>/`, cada um com o `_meta.md`. */
export function readMemoryProjects(root = path.join(dataDir(), 'wiki')): MemoryProject[] {
  const out: MemoryProject[] = [];
  for (const ws of safeDirs(root)) {
    const workspace = one(meta(path.join(root, ws))?.workspace) ?? ws;
    for (const pr of safeDirs(path.join(root, ws))) {
      const dir = path.join(root, ws, pr);
      const m = meta(dir);
      const name = one(m?.project);
      if (!name) continue;
      const pages = walk(dir).map((p) => ({ path: p, text: fs.readFileSync(path.join(dir, ...p.split('/')), 'utf8') }));
      out.push({ workspace, name, short: one(m?.legacy_name), identity: one(m?.identity), pages });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function safeDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

// ---------- gravação no ai-memory (API MCP por HTTP) ----------

function token(): string {
  for (const f of ['auth-token', path.join('auth-tokens', 'default')]) {
    try {
      const t = fs.readFileSync(path.join(dataDir(), f), 'utf8').trim();
      if (t) return t;
    } catch {}
  }
  throw new ObsidianError('Não achei o token do ai-memory na pasta dos dados');
}

let rpcId = 0;
/** Chama uma ferramenta do ai-memory. Erro da ferramenta vira exceção com a mensagem dela. */
export async function memoryTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${memoryUrl()}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ObsidianError('O ai-memory não está respondendo: suas notas vão quando ele voltar');
  }
  if (!res.ok) throw new ObsidianError(`O ai-memory respondeu ${res.status}`);
  const msg = (await res.json()) as { error?: { message?: string }; result?: { isError?: boolean; content?: { text?: string }[] } };
  if (msg.error) throw new ObsidianError(msg.error.message ?? 'Erro no ai-memory');
  const text = msg.result?.content?.[0]?.text;
  if (msg.result?.isError) throw new ObsidianError(text ?? 'Erro no ai-memory');
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return text;
  }
}

// ---------- a sincronização ----------

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const sameTarget = (a: NoteTarget, b: NoteTarget) => a.workspace === b.workspace && a.project === b.project && a.path === b.path;

/** Uma rodada completa. Se já houver uma rodando, roda de novo quando ela acabar. */
export async function syncObsidian(): Promise<ObsidianStatus> {
  if (!settings.enabled || !settings.vault) return obsidianStatus();
  if (syncing) {
    again = true;
    return obsidianStatus();
  }
  syncing = true;
  emit();
  try {
    do {
      again = false;
      last = await runSync(settings.vault);
    } while (again && settings.enabled);
  } catch (err) {
    last = { ...last, lastSync: Date.now(), error: (err as Error).message };
  } finally {
    syncing = false;
    emit();
  }
  return obsidianStatus();
}

async function runSync(vault: string): Promise<typeof last> {
  fs.mkdirSync(path.join(vault, NOTES_DIR), { recursive: true });
  let projects = readMemoryProjects();
  const folders = projectFolders(projects);
  const byFolder = new Map<string, { workspace: string; name: string }>();
  for (const [p, f] of folders) byFolder.set(f.toLowerCase(), { workspace: p.workspace, name: p.name });
  const defaultWs = projects.find((p) => p.workspace === 'default')?.workspace ?? projects[0]?.workspace ?? 'default';

  // 1. Minhas notas → ai-memory.
  const state = readJson<{ notes: Record<string, NoteState> }>(STATE_FILE(), { notes: {} });
  const notesDir = path.join(vault, NOTES_DIR);
  const seen = new Set<string>();
  const taken = new Map<string, string>();
  let error: string | undefined;
  let wrote = false;
  for (const rel of walk(notesDir)) {
    const target = noteTarget(rel, byFolder, defaultWs);
    if (!target) continue;
    // Duas notas com o mesmo caminho no ai-memory (ex.: "Ideia.md" e "ideia.md"): a segunda ganha um número.
    const key = (t: NoteTarget) => `${t.workspace}/${t.project}:${t.path}`;
    for (let i = 2; taken.has(key(target)) && taken.get(key(target)) !== rel; i++) target.path = target.path.replace(/(-\d+)?\.md$/, `-${i}.md`);
    taken.set(key(target), rel);
    seen.add(rel);
    let text: string;
    try {
      text = fs.readFileSync(path.join(notesDir, ...rel.split('/')), 'utf8');
    } catch {
      continue;
    }
    const h = hash(`${key(target)}\n${text}`);
    const prev = state.notes[rel];
    if (prev?.hash === h) continue;
    try {
      const { body, tags } = notePage(rel, text);
      await memoryTool('memory_write_page', { ...target, body, tags });
      if (prev && !sameTarget(prev.target, target)) await memoryTool('memory_delete_page', { ...prev.target }).catch(() => {});
      state.notes[rel] = { hash: h, target };
      wrote = true;
    } catch (err) {
      error = (err as Error).message;
      break;
    }
  }
  for (const [rel, prev] of Object.entries(state.notes)) {
    if (seen.has(rel) || error) continue;
    try {
      await memoryTool('memory_delete_page', { ...prev.target });
      delete state.notes[rel];
      wrote = true;
    } catch (err) {
      error = (err as Error).message;
    }
  }
  writeJson(STATE_FILE(), state);
  if (wrote) projects = readMemoryProjects(); // o projeto `obsidian` pode ter acabado de nascer

  // 2. ai-memory → espelho no vault.
  const notesByProject = new Map<string, string[]>();
  for (const [rel, n] of Object.entries(state.notes)) {
    if (!notesByProject.has(n.target.project)) notesByProject.set(n.target.project, []);
    notesByProject.get(n.target.project)!.push(`${NOTES_DIR}/${rel}`);
  }
  for (const l of notesByProject.values()) l.sort();
  const files = buildMirror({ projects, notesByProject });
  writeMirror(vault, files);
  const mirrored = [...files.keys()].length;
  return { lastSync: Date.now(), mirrored, notes: Object.keys(state.notes).length, ...(error ? { error } : {}) };
}

const isGenerated = (text: string) => {
  const v = parseFront(text).front[GENERATED_KEY];
  return (Array.isArray(v) ? v[0] : v) === GENERATED_VALUE;
};

/** Grava o espelho (só o que mudou) e apaga as notas geradas que sumiram. Nada fora de `ai-memory/`. */
export function writeMirror(vault: string, files: Map<string, string>) {
  const root = path.join(vault, MIRROR_DIR);
  for (const [rel, content] of files) {
    if (!rel.startsWith(`${MIRROR_DIR}/`) || rel.split('/').includes('..')) continue;
    const file = path.join(vault, ...rel.split('/'));
    let cur: string | undefined;
    try {
      cur = fs.readFileSync(file, 'utf8');
    } catch {}
    if (cur === content) continue;
    // Uma nota sua com o mesmo nome dentro do espelho não é sobrescrita.
    if (cur !== undefined && !isGenerated(cur)) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const wanted = new Set([...files.keys()].map((k) => k.slice(MIRROR_DIR.length + 1)));
  const prune = (dir: string, rel: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        prune(full, r);
        if (!fs.readdirSync(full).length) fs.rmdirSync(full);
      } else if (e.name.endsWith('.md') && !wanted.has(r)) {
        try {
          if (isGenerated(fs.readFileSync(full, 'utf8'))) fs.unlinkSync(full);
        } catch {}
      }
    }
  };
  if (fs.existsSync(root)) prune(root, '');
}
