// Ponte ai-memory ⇄ Obsidian: a conversão (pura) e a sincronização pelo servidor real, com
// uma pasta de dados do ai-memory temporária e um ai-memory falso (a API MCP por HTTP).

import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MIRROR_DIR,
  NOTES_DIR,
  buildMirror,
  noteTarget,
  notePage,
  parseFront,
  projectFolders,
  rewriteLinks,
  safeName,
  tagName,
  type MemoryProject,
} from '../shared/obsidian.ts';
import { newerObsidian, obsidianView } from '../web/logic.ts';
import { buildApp } from '../server/app.ts';
import { readMemoryProjects, stopObsidian, writeMirror } from '../server/obsidian.ts';
import { PORT, api, waitFor } from './helpers.ts';

const tmp = process.env.AI_OFFICE_TMP!;
const data = process.env.AI_OFFICE_MEMORY_DATA!;
const wiki = path.join(data, 'wiki');

const decision = `---
tags:
- decisao
- arquitetura
tier: semantic
type: Decision
generated:
  by: process:ai-memory/3.4.5
  at: 2026-11-24T15:50:48Z
---
# Artifex: nome e arquitetura

Ver [[gotchas/sefaz]] e [[outro:decisions/banco|o banco]]. Fora: [[nao-existe]].
`;
const session = `---
title: baixei, onde vejo o meu usuário?
type: Session Summary
generated:
  at: 2026-10-28T00:06:37Z
---
# baixei, onde vejo o meu usuário?

- **ended_at:** 2026-10-27T23:59:00Z
`;

const project = (name: string, pages: Record<string, string>, extra: Partial<MemoryProject> = {}): MemoryProject => ({
  workspace: 'default',
  name,
  pages: Object.entries(pages).map(([p, text]) => ({ path: p, text })),
  ...extra,
});

describe('frontmatter e nomes', () => {
  it('lê chaves, listas (- e [a, b]) e um nível de aninhamento', () => {
    const { front, body } = parseFront(decision);
    expect(front.tags).toEqual(['decisao', 'arquitetura']);
    expect(front.type).toBe('Decision');
    expect(front['generated.at']).toBe('2026-11-24T15:50:48Z');
    expect(front.generated).toBeUndefined();
    expect(body.startsWith('# Artifex')).toBe(true);
    expect(parseFront('---\ntags: [a, "b c"]\n---\nx').front.tags).toEqual(['a', 'b c']);
    expect(parseFront('sem frontmatter').body).toBe('sem frontmatter');
  });

  it('tags e nomes de pasta que o Obsidian e o Windows aceitam', () => {
    expect(tagName('Decisão Técnica!')).toBe('decisao-tecnica');
    expect(safeName('a:b/c?')).toBe('a-b-c-');
    expect(safeName('fim. ')).toBe('fim');
    const ps = [project('davidosanjoss-ai-office', {}, { short: 'ai-office' }), project('x', {}, { short: 'ai-office', workspace: 'trabalho' }), project('scratch', {})];
    expect([...projectFolders(ps).values()]).toEqual(['ai-office', 'ai-office (trabalho)', 'scratch']);
  });
});

describe('espelho da memória', () => {
  const projects = [
    project('meu-artifex', { 'decisions/artifex.md': decision, 'gotchas/sefaz.md': '# SEFAZ derruba\n', 'sessions/s1.md': session, '_meta.md': '---\nproject: meu-artifex\n---\n', 'log-2026-11.md': '# log\n', '_lint/x.md': 'x', 'obsidian/ideia.md': '---\ntags:\n- obsidian-nota\n---\n# Ideia\n' }, { short: 'artifex', identity: 'github.com/eu/artifex' }),
    project('outro', { 'decisions/banco.md': '# Banco\n' }),
  ];
  const files = buildMirror({ projects, notesByProject: new Map([['meu-artifex', [`${NOTES_DIR}/artifex/ideia.md`]]]) });

  it('uma nota por página, com tags, tipo, data, projeto e a marca de gerada; fora o manifesto, o log e a auditoria', () => {
    expect([...files.keys()].sort()).toEqual([
      'ai-memory/Início.md',
      'ai-memory/Linha do tempo/2026-10-27.md',
      'ai-memory/Linha do tempo/2026-11-24.md',
      'ai-memory/artifex/artifex.md',
      'ai-memory/artifex/decisions/artifex.md',
      'ai-memory/artifex/gotchas/sefaz.md',
      'ai-memory/artifex/sessions/s1.md',
      'ai-memory/outro/decisions/banco.md',
      'ai-memory/outro/outro.md',
    ]);
    const note = files.get('ai-memory/artifex/decisions/artifex.md')!;
    const { front } = parseFront(note);
    expect(front.tags).toEqual(['ai-memory', 'artifex', 'decisao', 'arquitetura']);
    expect(front).toMatchObject({ tipo: 'Decision', data: '2026-11-24', projeto: 'meu-artifex', 'ai-memory': 'decisions/artifex.md', gerado: 'ai-office' });
    expect(note).toContain('Projeto: [[ai-memory/artifex/artifex|artifex]] · Dia: [[ai-memory/Linha do tempo/2026-11-24|24/11/2026]]');
  });

  it('os links entre páginas (do projeto e de outro) apontam para as notas do espelho', () => {
    const note = files.get('ai-memory/artifex/decisions/artifex.md')!;
    expect(note).toContain('Ver [[ai-memory/artifex/gotchas/sefaz|sefaz]] e [[ai-memory/outro/decisions/banco|o banco]]. Fora: [[nao-existe]].');
    expect(rewriteLinks('[[ws/outro:decisions/banco.md]]', 'x', new Map([['outro:decisions/banco', 'ai-memory/outro/decisions/banco.md']]))).toBe('[[ai-memory/outro/decisions/banco|banco]]');
  });

  it('índice do projeto por seção (sessões das mais novas), suas notas, a linha do tempo e o início', () => {
    const index = files.get('ai-memory/artifex/artifex.md')!;
    expect(index).toContain('`github.com/eu/artifex` · 3 páginas no ai-memory');
    expect(index.indexOf('## Decisões')).toBeLessThan(index.indexOf('## Armadilhas'));
    expect(index.indexOf('## Armadilhas')).toBeLessThan(index.indexOf('## Sessões'));
    expect(index).toContain('- [[ai-memory/artifex/sessions/s1|baixei, onde vejo o meu usuário?]] · 27/10/2026');
    expect(index).toContain('## Suas notas\n\n- [[Minhas notas/artifex/ideia]]');
    // A nota que veio de "Minhas notas" não é duplicada no espelho.
    expect(files.has('ai-memory/artifex/obsidian/ideia.md')).toBe(false);
    expect(files.get('ai-memory/Linha do tempo/2026-11-24.md')).toContain('- artifex: [[ai-memory/artifex/decisions/artifex|Artifex: nome e arquitetura]]');
    const home = files.get('ai-memory/Início.md')!;
    expect(home).toContain('- [[ai-memory/artifex/artifex|artifex]] · 3 páginas · 24/11/2026');
    expect(home).toContain('[[ai-memory/Linha do tempo/2026-11-24|24/11/2026]]');
  });
});

describe('suas notas para o ai-memory', () => {
  const folders = new Map([['artifex', { workspace: 'default', name: 'meu-artifex' }]]);

  it('subpasta com o nome de um projeto vai para ele; o resto, para o projeto obsidian', () => {
    expect(noteTarget('artifex/Ideias/Preço Novo.md', folders)).toEqual({ workspace: 'default', project: 'meu-artifex', path: 'obsidian/ideias/preco-novo.md' });
    expect(noteTarget('Artifex.md', folders)).toEqual({ workspace: 'default', project: 'obsidian', path: 'notas/artifex.md' });
    expect(noteTarget('Viagem/Japão.md', folders, 'pessoal')).toEqual({ workspace: 'pessoal', project: 'obsidian', path: 'notas/viagem/japao.md' });
    expect(noteTarget('imagem.png', folders)).toBeUndefined();
    expect(noteTarget('../fora.md', folders)).toBeUndefined();
    expect(noteTarget('.trash/x.md', folders)).toBeUndefined();
  });

  it('o corpo sai sem o frontmatter, com título e as tags dele', () => {
    expect(notePage('a/Ideia.md', '---\ntags: [Produto, preço]\n---\nTexto')).toEqual({ body: '# Ideia\n\nTexto\n', tags: ['obsidian-nota', 'produto', 'preco'] });
    expect(notePage('x.md', '# Já tem\n\nok').body).toBe('# Já tem\n\nok\n');
  });
});

describe('estado no topo', () => {
  it('desligado, sincronizando, sincronizado e com erro', () => {
    expect(obsidianView(undefined).tone).toBe('off');
    expect(obsidianView({ enabled: false, vault: '', syncing: false, rev: 0 }).state).toContain('Escolha a pasta');
    expect(obsidianView({ enabled: true, vault: '/v', syncing: true, rev: 0 }).tone).toBe('busy');
    const ok = obsidianView({ enabled: true, vault: '/v', syncing: false, lastSync: 1000, mirrored: 9, notes: 1, rev: 0 }, 1000 + 5 * 60_000);
    expect(ok).toEqual({ label: 'Obsidian', tone: 'on', state: 'Sincronizado há 5 min. 9 notas no espelho, 1 nota sua no ai-memory.' });
    expect(obsidianView({ enabled: true, vault: '/v', syncing: false, lastSync: 1, error: 'fora do ar', rev: 0 }, 2).tone).toBe('warn');
  });

  it('fica com o estado mais novo, mesmo que a resposta do Salvar chegue depois do WebSocket', () => {
    const busy = { enabled: true, vault: '/v', syncing: true, rev: 4 };
    const done = { enabled: true, vault: '/v', syncing: false, lastSync: 1, rev: 5 };
    expect(newerObsidian(done, busy)).toBe(done);
    expect(newerObsidian(busy, done)).toBe(done);
    expect(newerObsidian(undefined, busy)).toBe(busy);
  });
});

describe('gravar o espelho no vault', () => {
  const vault = path.join(tmp, 'vault-espelho');

  it('só reescreve o que mudou, apaga as geradas que sumiram e nunca mexe numa nota sua', () => {
    const mine = path.join(vault, MIRROR_DIR, 'minha.md');
    fs.mkdirSync(path.dirname(mine), { recursive: true });
    fs.writeFileSync(mine, '# escrevi aqui\n');
    const gen = (t: string) => `---\ngerado: ai-office\n---\n${t}`;
    writeMirror(vault, new Map([['ai-memory/a/x.md', gen('1')], ['ai-memory/b/y.md', gen('2')], ['ai-memory/minha.md', gen('não')], ['fora.md', gen('não')]]));
    expect(fs.readFileSync(path.join(vault, 'ai-memory', 'a', 'x.md'), 'utf8')).toBe(gen('1'));
    expect(fs.readFileSync(mine, 'utf8')).toBe('# escrevi aqui\n');
    expect(fs.existsSync(path.join(vault, 'fora.md'))).toBe(false);
    const before = fs.statSync(path.join(vault, 'ai-memory', 'a', 'x.md')).mtimeMs;
    writeMirror(vault, new Map([['ai-memory/a/x.md', gen('1')]]));
    expect(fs.statSync(path.join(vault, 'ai-memory', 'a', 'x.md')).mtimeMs).toBe(before);
    expect(fs.existsSync(path.join(vault, 'ai-memory', 'b'))).toBe(false); // pasta vazia sai
    expect(fs.existsSync(mine)).toBe(true);
  });
});

describe('sincronização pelo servidor', () => {
  let app: FastifyInstance;
  let fake: http.Server;
  const calls: { name: string; args: any }[] = [];
  let down = false;
  const vault = path.join(tmp, 'vault');
  const ws = path.join(wiki, 'ws1');
  const proj = path.join(ws, 'p1');

  beforeAll(async () => {
    // Pasta de dados como a do ai-memory: wiki/<workspace>/<projeto>/ com os manifestos.
    fs.mkdirSync(path.join(proj, 'decisions'), { recursive: true });
    fs.writeFileSync(path.join(ws, '_meta.md'), '---\nworkspace: default\ntype: Scope Manifest\n---\n');
    fs.writeFileSync(path.join(proj, '_meta.md'), '---\nproject: eu-artifex\nlegacy_name: artifex\nidentity: github.com/eu/artifex\n---\n');
    fs.writeFileSync(path.join(proj, 'decisions', 'artifex.md'), decision);
    fs.writeFileSync(path.join(data, 'auth-token'), 'segredo\n');
    // ai-memory falso: grava/apaga a página na pasta, como o de verdade.
    fake = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const msg = JSON.parse(raw);
        if (down || req.headers.authorization !== 'Bearer segredo') {
          res.writeHead(down ? 503 : 401).end();
          return;
        }
        const { name, arguments: args } = msg.params;
        calls.push({ name, args });
        const dir = args.project === 'eu-artifex' ? proj : path.join(ws, 'p-obsidian');
        const file = path.join(dir, ...args.path.split('/'));
        if (name === 'memory_write_page') {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          if (dir !== proj) fs.writeFileSync(path.join(dir, '_meta.md'), `---\nproject: ${args.project}\n---\n`);
          fs.writeFileSync(file, `---\ntags:\n${args.tags.map((t: string) => `- ${t}`).join('\n')}\n---\n${args.body}`);
        } else fs.rmSync(file, { force: true });
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"ok":true}' }] } }));
      });
    });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    process.env.AI_OFFICE_MEMORY_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    app = await buildApp({ port: PORT });
    await app.listen({ host: '127.0.0.1', port: PORT });
  });

  afterAll(async () => {
    stopObsidian();
    await app?.close();
    await new Promise((r) => fake?.close(r));
  });

  beforeEach(() => {
    down = false;
  });

  it('lê os projetos da pasta de dados do ai-memory', () => {
    const ps = readMemoryProjects();
    expect(ps.map((p) => [p.workspace, p.name, p.short, p.identity])).toEqual([['default', 'eu-artifex', 'artifex', 'github.com/eu/artifex']]);
    expect(ps[0].pages.map((p) => p.path).sort()).toEqual(['_meta.md', 'decisions/artifex.md']);
  });

  it('não liga sem pasta nem com caminho relativo', async () => {
    expect((await api('PUT', '/api/obsidian', { enabled: true })).status).toBe(400);
    expect((await api('PUT', '/api/obsidian', { vault: 'relativo/vault' })).data.error).toContain('caminho completo');
    expect((await api('GET', '/api/obsidian')).data).toMatchObject({ enabled: false, vault: '' });
  });

  it('ligado: espelha a memória, manda suas notas e apaga do ai-memory a que você apagou', async () => {
    fs.mkdirSync(path.join(vault, NOTES_DIR, 'artifex'), { recursive: true });
    fs.writeFileSync(path.join(vault, NOTES_DIR, 'artifex', 'Preço.md'), 'Cobrar por usuário');
    fs.writeFileSync(path.join(vault, NOTES_DIR, 'Viagem.md'), '# Viagem\n\nJapão em abril');
    const on = await api('PUT', '/api/obsidian', { vault, enabled: true });
    expect(on.status).toBe(200);
    await waitFor(async () => (await api('GET', '/api/obsidian')).data.lastSync !== undefined, 5000, 'primeira sincronização');
    const st = (await api('GET', '/api/obsidian')).data;
    expect(st).toMatchObject({ enabled: true, vault, syncing: false, notes: 2 });
    expect(st.error).toBeUndefined();
    expect(calls.map((c) => [c.name, c.args.project, c.args.path]).sort()).toEqual([
      ['memory_write_page', 'eu-artifex', 'obsidian/preco.md'],
      ['memory_write_page', 'obsidian', 'notas/viagem.md'],
    ]);
    expect(calls.find((c) => c.args.path === 'obsidian/preco.md')!.args).toMatchObject({ workspace: 'default', body: '# Preço\n\nCobrar por usuário\n', tags: ['obsidian-nota'] });
    // O espelho: a página do projeto, o índice com as suas notas e o projeto obsidian que nasceu.
    const read = (...p: string[]) => fs.readFileSync(path.join(vault, MIRROR_DIR, ...p), 'utf8');
    expect(read('artifex', 'decisions', 'artifex.md')).toContain('# Artifex: nome e arquitetura');
    expect(read('artifex', 'artifex.md')).toContain('- [[Minhas notas/artifex/Preço]]');
    expect(read('obsidian', 'obsidian.md')).toContain('- [[Minhas notas/Viagem]]');
    expect(fs.existsSync(path.join(vault, MIRROR_DIR, 'artifex', 'obsidian'))).toBe(false);

    // Sem mudança: nada vai de novo para o ai-memory.
    calls.length = 0;
    await api('POST', '/api/obsidian/sync');
    expect(calls).toEqual([]);

    // Editou uma e apagou a outra.
    fs.writeFileSync(path.join(vault, NOTES_DIR, 'artifex', 'Preço.md'), 'Cobrar por empresa');
    fs.rmSync(path.join(vault, NOTES_DIR, 'Viagem.md'));
    const after = (await api('POST', '/api/obsidian/sync')).data;
    expect(after.notes).toBe(1);
    expect(calls.map((c) => [c.name, c.args.path]).sort()).toEqual([
      ['memory_delete_page', 'notas/viagem.md'],
      ['memory_write_page', 'obsidian/preco.md'],
    ]);
    expect(read('obsidian', 'obsidian.md')).not.toContain('Viagem');
  });

  it('com o ai-memory fora do ar o espelho continua e a nota vai na próxima', async () => {
    fs.writeFileSync(path.join(vault, NOTES_DIR, 'Nova.md'), 'ideia nova');
    down = true;
    calls.length = 0;
    const st = (await api('POST', '/api/obsidian/sync')).data;
    expect(st.error).toContain('503');
    expect(fs.existsSync(path.join(vault, MIRROR_DIR, 'Início.md'))).toBe(true);
    down = false;
    const ok = (await api('POST', '/api/obsidian/sync')).data;
    expect(ok.error).toBeUndefined();
    expect(calls.map((c) => c.args.path)).toEqual(['notas/nova.md']);
  });

  it('desligado: para de sincronizar', async () => {
    expect((await api('PUT', '/api/obsidian', { enabled: false })).data).toMatchObject({ enabled: false, vault });
    calls.length = 0;
    fs.writeFileSync(path.join(vault, NOTES_DIR, 'Depois.md'), 'x');
    expect((await api('POST', '/api/obsidian/sync')).data.enabled).toBe(false);
    expect(calls).toEqual([]);
  });
});
