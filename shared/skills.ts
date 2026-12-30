// Catálogo curado de skills/plugins para o AI Office (Claude Code, Codex e Antigravity).
// Regra pura (sem I/O), compartilhada entre servidor, interface e testes.

import type { DelegateKind } from './delegation.ts';
import type { ProfessionId } from './professions.ts';

export type SkillScope = 'global' | 'project';

export interface SkillPack {
  id: string;
  name: string;
  /** Repositório GitHub (owner/repo) usado no `npx skills add`. */
  repo: string;
  /** global: instalado em ~/.agents/skills + symlinks em Claude/Antigravity; project: opt-in na pasta do projeto. */
  defaultScope: SkillScope;
  /** Lista curada de skills do repositório (vazio = seleção sob demanda por projeto, ex.: marketingskills). */
  skills: readonly string[];
  /** Profissões Asgard que usam este pacote. */
  professions: readonly ProfessionId[];
  summary: string;
}

export const SKILL_CATALOG: readonly SkillPack[] = [
  {
    id: 'mattpocock',
    name: 'Matt Pocock Skills',
    repo: 'mattpocock/skills',
    defaultScope: 'global',
    skills: [
      'grill-me',
      'grill-with-docs',
      'wayfinder',
      'to-spec',
      'to-tickets',
      'code-review',
      'pr',
      'retro',
      'improve-codebase-architecture',
      'research',
    ],
    professions: ['master', 'reviewer'],
    summary: 'Discovery, spec, quebra em tópicos, code review, PR e retrospectiva (base do Odin).',
  },
  {
    id: 'superpowers',
    name: 'Superpowers',
    repo: 'obra/superpowers',
    defaultScope: 'global',
    skills: ['test-driven-development', 'systematic-debugging', 'verification-before-completion', 'receiving-code-review'],
    professions: ['backend', 'frontend', 'debugger', 'qa'],
    summary: 'TDD rigoroso, debugging sistemático e verificação obrigatória com evidência (base dos workers).',
  },
  {
    id: 'ponytail',
    name: 'Ponytail',
    repo: 'DietrichGebert/ponytail',
    defaultScope: 'global',
    skills: ['ponytail', 'ponytail-review', 'ponytail-audit', 'ponytail-debt'],
    professions: ['backend', 'frontend', 'debugger', 'reviewer'],
    summary: 'Mindset YAGNI anti-over-engineering (full no Backend, lite no Frontend) + auditoria de bloat.',
  },
  {
    id: 'security-audit',
    name: 'Cloudflare Security Audit',
    repo: 'cloudflare/security-audit-skill',
    defaultScope: 'global',
    skills: ['security-audit'],
    professions: ['security'],
    summary: 'Auditoria de segurança multi-estágio (diff-review em PRs e full/six-phase sob demanda).',
  },
  {
    id: 'codeminer42',
    name: 'Codeminer42 Skills',
    repo: 'Codeminer42/skills',
    defaultScope: 'global',
    skills: ['adr-setup', 'threat-model', 'user-qa', 'review-that-runs', 'sherlock'],
    professions: ['architect', 'security', 'qa', 'reviewer', 'debugger'],
    summary: 'ADRs, modelagem de ameaças STRIDE, QA real com Playwright, review rodando o app e Sherlock.',
  },
  {
    id: 'i-have-adhd',
    name: 'i-have-adhd',
    repo: 'ayghri/i-have-adhd',
    defaultScope: 'global',
    skills: ['i-have-adhd'],
    professions: ['master'],
    summary: 'Comunicação direta e ação-primeiro para o Odin nos Gates de aprovação.',
  },
  {
    id: 'token-diet',
    name: 'Token Diet (Kulaxyz)',
    repo: 'Kulaxyz/token-diet',
    defaultScope: 'global',
    skills: ['token-diet'],
    professions: ['backend', 'frontend', 'debugger', 'reviewer', 'security', 'qa', 'architect', 'marketing'],
    summary: 'Economia de tokens (~31%) nos workers; escala para ultra quando a cota aperta.',
  },
  {
    id: 'impeccable',
    name: 'Impeccable',
    repo: 'pbakaus/impeccable',
    defaultScope: 'global',
    skills: ['impeccable'],
    professions: ['frontend', 'marketing'],
    summary: 'Design e UX anti-"AI slop" (layout, polish, critique, audit, DESIGN.md) para a Freya.',
  },
  {
    id: 'archify',
    name: 'Archify',
    repo: 'tt-a1i/archify',
    defaultScope: 'global',
    skills: ['archify', 'archify-pr'],
    professions: ['architect'],
    summary: 'Diagramas técnicos interativos em HTML validados no código + walkthrough visual de PRs.',
  },
  {
    id: 'marketingskills',
    name: 'MarketingSkills (por projeto)',
    repo: 'coreyhaines31/marketingskills',
    defaultScope: 'project',
    skills: ['product-marketing-context', 'copywriting', 'seo-audit', 'page-cro', 'pricing-strategy'],
    professions: ['marketing'],
    summary: 'Subconjunto curado de Growth/Marketing (instalar apenas em projetos de produto/SaaS para o Bragi).',
  },
];

export interface SkillPackStatus {
  id: string;
  name: string;
  repo: string;
  defaultScope: SkillScope;
  professions: readonly ProfessionId[];
  summary: string;
  total: number;
  /** Quantas skills do pacote existem em cada provedor (escopo padrão do pacote). */
  installed: Record<DelegateKind, number>;
  /** Skills que ainda faltam em pelo menos um dos 3 provedores. */
  missing: string[];
  /** Quantas skills estão no diretório universal (.agents/skills) mas faltam linkar em Claude ou Antigravity. */
  unsynced: number;
}

export interface SkillsOverview {
  scope: { globalRoot: string; projectRoot?: string };
  packs: SkillPackStatus[];
  totals: { expectedGlobal: number; claude: number; codex: number; antigravity: number };
}

export function findSkillPack(id: string): SkillPack | undefined {
  const key = id.trim().toLowerCase();
  return SKILL_CATALOG.find((p) => p.id === key);
}

/** Argumentos do `npx skills add` para instalar um pacote curado nos 3 provedores. */
export function buildSkillsInstallArgs(pack: SkillPack, opts: { scope: SkillScope; skills?: string[] }): string[] {
  const list = (opts.skills?.length ? opts.skills : [...pack.skills]).map((s) => s.trim()).filter(Boolean);
  const args = ['--yes', 'skills@latest', 'add', pack.repo];
  if (opts.scope === 'global') args.push('-g');
  args.push('-a', 'claude-code', 'codex', 'antigravity');
  if (list.length) args.push('-s', ...list);
  args.push('-y', '--no-telemetry');
  return args;
}
