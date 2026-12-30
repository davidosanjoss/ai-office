// Gerenciador unificado de skills para Claude Code, Codex e Antigravity.
// - Descobre quais skills curadas estão instaladas em cada provedor (global e por projeto);
// - Sincroniza symlinks de .agents/skills (universal/Codex) para Claude Code e Antigravity;
// - Instala pacotes curados nos 3 provedores via `npx skills add`.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DelegateKind } from '../shared/delegation.ts';
import {
  SKILL_CATALOG,
  type SkillPackStatus,
  type SkillScope,
  type SkillsOverview,
  buildSkillsInstallArgs,
  findSkillPack,
} from '../shared/skills.ts';
import { ANTIGRAVITY_CONFIG_DIR, CLAUDE_DIR, isWindows, ptyCommand, which } from './platform.ts';

export class SkillsError extends Error {}

export interface SkillRoots {
  codex: string;
  claude: string;
  antigravity: string;
}

const agentsGlobalDir = () => process.env.AI_OFFICE_AGENTS_DIR ?? path.join(os.homedir(), '.agents');
const claudeGlobalDir = () => process.env.AI_OFFICE_CLAUDE_DIR ?? CLAUDE_DIR;
const agyGlobalDir = () => process.env.AI_OFFICE_ANTIGRAVITY_CONFIG_DIR ?? ANTIGRAVITY_CONFIG_DIR;

export function globalSkillRoots(): SkillRoots {
  return {
    codex: path.join(agentsGlobalDir(), 'skills'),
    claude: path.join(claudeGlobalDir(), 'skills'),
    antigravity: path.join(agyGlobalDir(), 'skills'),
  };
}

/** No projeto, Codex e Antigravity leem a mesma pasta (.agents/skills); Claude lê .claude/skills. */
export function projectSkillRoots(projectPath: string): SkillRoots {
  const shared = path.join(projectPath, '.agents', 'skills');
  return {
    codex: shared,
    claude: path.join(projectPath, '.claude', 'skills'),
    antigravity: shared,
  };
}

function hasSkill(root: string, name: string): boolean {
  try {
    return fs.existsSync(path.join(root, name, 'SKILL.md'));
  } catch {
    return false;
  }
}

function listInstalledSkills(root: string): string[] {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => !d.name.startsWith('.') && (d.isDirectory() || d.isSymbolicLink()) && hasSkill(root, d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/** Panorama das 10 coleções curadas em Claude Code, Codex e Antigravity. */
export function skillsOverview(projectPath?: string): SkillsOverview {
  const globalRoots = globalSkillRoots();
  const projRoots = projectPath ? projectSkillRoots(projectPath) : undefined;
  const packs: SkillPackStatus[] = [];

  let expectedGlobal = 0;
  let globalClaude = 0;
  let globalCodex = 0;
  let globalAgy = 0;

  for (const pack of SKILL_CATALOG) {
    const roots = pack.defaultScope === 'project' && projRoots ? projRoots : pack.defaultScope === 'global' ? globalRoots : undefined;
    const installed: Record<DelegateKind, number> = { claude: 0, codex: 0, antigravity: 0 };
    const missing: string[] = [];
    let unsynced = 0;

    if (roots) {
      for (const name of pack.skills) {
        const c = hasSkill(roots.claude, name);
        const x = hasSkill(roots.codex, name);
        const a = hasSkill(roots.antigravity, name);
        if (c) installed.claude++;
        if (x) installed.codex++;
        if (a) installed.antigravity++;
        if (!c || !x || !a) missing.push(name);
        if (x && (!c || !a)) unsynced++;
      }
    } else {
      missing.push(...pack.skills);
    }

    if (pack.defaultScope === 'global') {
      expectedGlobal += pack.skills.length;
      globalClaude += installed.claude;
      globalCodex += installed.codex;
      globalAgy += installed.antigravity;
    }

    packs.push({
      id: pack.id,
      name: pack.name,
      repo: pack.repo,
      defaultScope: pack.defaultScope,
      professions: pack.professions,
      summary: pack.summary,
      total: pack.skills.length,
      installed,
      missing,
      unsynced,
    });
  }

  return {
    scope: { globalRoot: globalRoots.codex, ...(projRoots ? { projectRoot: projRoots.codex } : {}) },
    packs,
    totals: { expectedGlobal, claude: globalClaude, codex: globalCodex, antigravity: globalAgy },
  };
}

function linkOrCopy(src: string, dest: string) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    const target = isWindows ? src : path.relative(path.dirname(dest), src);
    fs.symlinkSync(target, dest, isWindows ? 'junction' : 'dir');
  } catch {
    fs.cpSync(src, dest, { recursive: true });
  }
}

/**
 * Sincronização determinística (sem rede): garante que toda skill presente no diretório universal
 * (.agents/skills) esteja linkada em Claude Code e Antigravity (e vice-versa no projeto).
 */
export function syncSkillLinks(projectPath?: string): { synced: number; details: string[] } {
  let synced = 0;
  const details: string[] = [];

  const syncScope = (roots: SkillRoots, label: string) => {
    const universal = listInstalledSkills(roots.codex);
    for (const name of universal) {
      const src = path.join(roots.codex, name);
      for (const [provider, destRoot] of [
        ['claude', roots.claude],
        ['antigravity', roots.antigravity],
      ] as const) {
        if (path.resolve(destRoot) === path.resolve(roots.codex)) continue;
        if (hasSkill(destRoot, name)) continue;
        const dest = path.join(destRoot, name);
        // Remove symlink quebrado antigo se existir.
        try {
          if (fs.lstatSync(dest).isSymbolicLink()) fs.rmSync(dest, { force: true });
        } catch {}
        linkOrCopy(src, dest);
        synced++;
        details.push(`${label}: ${name} → ${provider}`);
      }
    }
  };

  syncScope(globalSkillRoots(), 'global');
  if (projectPath && fs.existsSync(projectPath)) syncScope(projectSkillRoots(projectPath), path.basename(projectPath));
  return { synced, details };
}

function npxBin(): string | undefined {
  if ('AI_OFFICE_NPX_BIN' in process.env) return process.env.AI_OFFICE_NPX_BIN || undefined;
  return which('npx');
}

/** Instala ou atualiza um pacote curado nos 3 provedores via `npx skills add` e sincroniza links. */
export async function installSkillPack(
  packId: string,
  opts: { scope?: SkillScope; projectPath?: string; skills?: string[] } = {},
): Promise<{ output: string; synced: number }> {
  const pack = findSkillPack(packId);
  if (!pack) throw new SkillsError(`Pacote de skills "${packId}" não está no catálogo.`);
  const scope: SkillScope = opts.scope ?? pack.defaultScope;
  if (scope === 'project' && (!opts.projectPath || !fs.existsSync(opts.projectPath))) {
    throw new SkillsError('Escolha um projeto aberto na sala para instalar este pacote por projeto.');
  }
  const customSkills = opts.skills?.map((s) => s.trim()).filter(Boolean);
  if (customSkills?.some((s) => !/^[a-z0-9][a-z0-9._-]{0,80}$/i.test(s))) {
    throw new SkillsError('Nome de skill inválido.');
  }

  const bin = npxBin();
  if (!bin) throw new SkillsError('npx não encontrado no PATH.');
  const args = buildSkillsInstallArgs(pack, { scope, skills: customSkills });
  const cmd = ptyCommand(bin, args);
  const cwd = scope === 'project' ? opts.projectPath! : os.homedir();

  const output = await new Promise<string>((resolve, reject) => {
    execFile(
      cmd.file,
      cmd.args,
      { cwd, env: { ...process.env, CI: '1' }, timeout: 180_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const clean = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*m/g, '').trim();
        if (err) reject(new SkillsError(`Falha ao instalar ${pack.name}: ${clean.split('\n').at(-1) ?? err.message}`));
        else resolve(clean);
      },
    );
  });

  const { synced } = syncSkillLinks(scope === 'project' ? opts.projectPath : undefined);
  return { output, synced };
}
