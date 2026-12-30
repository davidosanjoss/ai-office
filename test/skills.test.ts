import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { SKILL_CATALOG, buildSkillsInstallArgs, findSkillPack } from '../shared/skills.ts';
import { SkillsError, globalSkillRoots, installSkillPack, projectSkillRoots, skillsOverview, syncSkillLinks } from '../server/skills.ts';
import { tempDir } from './helpers.ts';

function seedSkill(root: string, name: string) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: teste\n---\n`);
}

describe('catálogo e gerenciador de skills unificadas', () => {
  beforeEach(() => {
    const roots = globalSkillRoots();
    for (const d of [roots.codex, roots.claude, roots.antigravity]) fs.rmSync(d, { recursive: true, force: true });
    delete process.env.AI_OFFICE_NPX_BIN;
  });

  it('catálogo curado contém os 10 pacotes (29 globais + 5 por projeto para o Bragi) e monta comandos corretos', () => {
    expect(SKILL_CATALOG).toHaveLength(10);
    const globalCount = SKILL_CATALOG.filter((p) => p.defaultScope === 'global').reduce((n, p) => n + p.skills.length, 0);
    expect(globalCount).toBe(29);
    const mkt = findSkillPack('marketingskills')!;
    expect(mkt.defaultScope).toBe('project');
    expect(buildSkillsInstallArgs(mkt, { scope: 'project' })).toEqual([
      '--yes',
      'skills@latest',
      'add',
      'coreyhaines31/marketingskills',
      '-a',
      'claude-code',
      'codex',
      'antigravity',
      '-s',
      ...mkt.skills,
      '-y',
      '--no-telemetry',
    ]);
    const mp = findSkillPack('mattpocock')!;
    expect(buildSkillsInstallArgs(mp, { scope: 'global' })).toContain('-g');
  });

  it('detecta skills instaladas e sincroniza symlinks do diretório universal para Claude Code e Antigravity', () => {
    const roots = globalSkillRoots();
    seedSkill(roots.codex, 'token-diet');
    seedSkill(roots.codex, 'impeccable');

    const before = skillsOverview();
    expect(before.totals).toEqual({ expectedGlobal: 29, claude: 0, codex: 2, antigravity: 0 });
    const dietBefore = before.packs.find((p) => p.id === 'token-diet')!;
    expect(dietBefore.installed).toEqual({ claude: 0, codex: 1, antigravity: 0 });
    expect(dietBefore.unsynced).toBe(1);

    const synced = syncSkillLinks();
    expect(synced.synced).toBe(4); // 2 skills × (claude + antigravity)
    expect(syncSkillLinks().synced).toBe(0); // idempotente

    const after = skillsOverview();
    expect(after.totals).toEqual({ expectedGlobal: 29, claude: 2, codex: 2, antigravity: 2 });
    expect(after.packs.find((p) => p.id === 'token-diet')?.missing).toEqual([]);
  });

  it('sincroniza também skills por projeto (.agents/skills → .claude/skills)', () => {
    const proj = tempDir('skills-proj');
    const pRoots = projectSkillRoots(proj);
    seedSkill(pRoots.codex, 'copywriting');
    seedSkill(pRoots.codex, 'seo-audit');

    expect(skillsOverview(proj).packs.find((p) => p.id === 'marketingskills')?.installed).toEqual({
      claude: 0,
      codex: 2,
      antigravity: 2,
    });
    const res = syncSkillLinks(proj);
    expect(res.synced).toBe(2);
    expect(skillsOverview(proj).packs.find((p) => p.id === 'marketingskills')?.installed).toEqual({
      claude: 2,
      codex: 2,
      antigravity: 2,
    });
  });

  it('installSkillPack executa npx falso, sincroniza os 3 provedores e valida erros', async () => {
    const fakeNpx = path.join(process.env.AI_OFFICE_TMP!, 'fake-npx.mjs');
    const roots = globalSkillRoots();
    fs.writeFileSync(
      fakeNpx,
      `import fs from 'node:fs'; import path from 'node:path';
const root = ${JSON.stringify(roots.codex)};
const dir = path.join(root, 'i-have-adhd');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\\nname: i-have-adhd\\n---\\n');
console.log('installed:', process.argv.slice(2).join(' '));
`,
    );
    process.env.AI_OFFICE_NPX_BIN = fakeNpx;

    const res = await installSkillPack('i-have-adhd');
    expect(res.output).toContain('ayghri/i-have-adhd');
    expect(res.synced).toBe(2);
    expect(skillsOverview().packs.find((p) => p.id === 'i-have-adhd')?.installed).toEqual({ claude: 1, codex: 1, antigravity: 1 });

    await expect(installSkillPack('desconhecido')).rejects.toThrow(SkillsError);
    await expect(installSkillPack('marketingskills')).rejects.toThrow(/projeto/i);
    await expect(installSkillPack('i-have-adhd', { skills: ['../ruim'] })).rejects.toThrow(/inválido/i);
  });
});
