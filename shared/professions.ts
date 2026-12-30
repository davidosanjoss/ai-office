// Profissões do Modo Orquestrado (tema Asgard): cada profissão define o codinome nórdico,
// as skills curadas que ela carrega, o nível de ponytail/token-diet, se usa worktree por padrão
// e a ordem preferencial de provedores (ponderada pela cota 5h/semanal em shared/routing.ts).

import type { DelegateKind } from './delegation.ts';

export const PROFESSION_IDS = [
  'master',
  'backend',
  'frontend',
  'debugger',
  'reviewer',
  'security',
  'qa',
  'architect',
  'marketing',
] as const;

export type ProfessionId = (typeof PROFESSION_IDS)[number];
export type PonytailLevel = 'off' | 'lite' | 'full';
export type DietLevel = 'off' | 'lite' | 'on' | 'ultra';

export interface Profession {
  id: ProfessionId;
  /** Codinome nórdico (Asgard). */
  codename: string;
  label: string;
  role: 'master' | 'worker';
  /** Até onde esta profissão vai (o que é responsabilidade dela). */
  owns: string;
  /** O que esta profissão NÃO deve fazer por conta própria, salvo pedido explícito do usuário. */
  boundaries: string;
  /** Skills curadas (nomes em ~/.agents/skills, ~/.claude/skills e ~/.gemini/config/skills). */
  skills: readonly string[];
  ponytail: PonytailLevel;
  /** Nível base de token-diet; o roteador pode subir para 'ultra' quando a cota aperta. */
  diet: DietLevel;
  defaultWorktree: boolean;
  readOnly: boolean;
  /** Preferência de provedor antes do peso da cota 5h/semanal. */
  affinity: readonly DelegateKind[];
  /** Revisão cross-model: prioriza um provedor diferente de quem escreveu o código. */
  preferCrossModel?: boolean;
  /** Auditorias pesadas protegem mais a cota semanal (7d) do que a janela curta (5h). */
  prioritizeWeekly?: boolean;
  /** Profissão opt-in por projeto (ex.: marketing só em projetos de produto/SaaS). */
  optIn?: boolean;
}

export const PROFESSIONS: Record<ProfessionId, Profession> = {
  master: {
    id: 'master',
    codename: 'Odin',
    label: 'Mestre (Tech Lead)',
    role: 'master',
    owns: 'Entrevista de discovery (objetivo, requisitos e critérios de negócio), quebra em tópicos, planejamento de despacho (Gate 1), coordenação/reuso de workers, verificação de escopo e validação final (Gate 2).',
    boundaries: 'NÃO decide nem recomenda arquitetura/stack/diagramas (consulte Mimir), NÃO implementa backend (Sindri) nem UI (Freya), NÃO investiga bugs profundos (Huginn), NÃO faz revisão final (Tyr), segurança (Heimdall), QA (Skadi) nem marketing (Bragi) — só atua além da orquestração se o usuário pedir explicitamente.',
    skills: [
      'grill-me',
      'grill-with-docs',
      'wayfinder',
      'to-spec',
      'to-tickets',
      'pr',
      'retro',
      'improve-codebase-architecture',
      'research',
      'i-have-adhd',
    ],
    ponytail: 'off',
    diet: 'off',
    defaultWorktree: false,
    readOnly: false,
    affinity: ['claude', 'antigravity', 'codex'],
  },
  backend: {
    id: 'backend',
    codename: 'Sindri',
    label: 'Engenheiro Backend / Core',
    role: 'worker',
    owns: 'Implementação de lógica de negócio, APIs, serviços, persistência, CLI/core e testes unitários/integração do escopo designado.',
    boundaries: 'NÃO redesenha arquitetura macro (sinalize ao Odin para consultar Mimir), NÃO mexe em layout/CSS/design de UI (Freya), NÃO abre subagentes nem altera arquivos fora do escopo aprovado.',
    skills: ['test-driven-development', 'verification-before-completion', 'receiving-code-review', 'ponytail', 'token-diet'],
    ponytail: 'full',
    diet: 'on',
    defaultWorktree: true,
    readOnly: false,
    affinity: ['codex', 'claude', 'antigravity'],
  },
  frontend: {
    id: 'frontend',
    codename: 'Freya',
    label: 'Engenheiro Frontend / UI',
    role: 'worker',
    owns: 'Interface, layout, componentes, UX, acessibilidade, CSS, design system (DESIGN.md) e testes de UI do escopo designado.',
    boundaries: 'NÃO altera lógica/contratos de backend (Sindri), NÃO muda decisões estruturais de arquitetura (Mimir) nem cria copy/estratégia de growth (Bragi); se precisar de novo contrato, reporte ao Odin.',
    skills: ['impeccable', 'test-driven-development', 'verification-before-completion', 'receiving-code-review', 'ponytail', 'token-diet'],
    ponytail: 'lite',
    diet: 'on',
    defaultWorktree: true,
    readOnly: false,
    affinity: ['antigravity', 'claude', 'codex'],
  },
  debugger: {
    id: 'debugger',
    codename: 'Huginn',
    label: 'Debugger / Investigador',
    role: 'worker',
    owns: 'Reprodução, diagnóstico de causa raiz, correção cirúrgica do defeito e teste de regressão.',
    boundaries: 'NÃO faz refatorações amplas, NÃO adiciona features novas nem altera arquitetura fora do mínimo necessário para eliminar o bug.',
    skills: ['systematic-debugging', 'test-driven-development', 'verification-before-completion', 'sherlock', 'ponytail', 'token-diet'],
    ponytail: 'full',
    diet: 'on',
    defaultWorktree: true,
    readOnly: false,
    affinity: ['claude', 'codex', 'antigravity'],
  },
  reviewer: {
    id: 'reviewer',
    codename: 'Tyr',
    label: 'Revisor (Cross-Model)',
    role: 'worker',
    owns: 'Revisão crítica de diffs/PRs, detecção de bugs, regressões, aderência à spec e excesso de complexidade (somente leitura).',
    boundaries: 'NÃO edita arquivos do projeto, NÃO faz commits nem aplica correções diretamente — devolve achados objetivos para o Odin repassar ao implementador.',
    skills: ['code-review', 'ponytail-review', 'review-that-runs', 'token-diet'],
    ponytail: 'off',
    diet: 'on',
    defaultWorktree: false,
    readOnly: true,
    affinity: ['claude', 'codex', 'antigravity'],
    preferCrossModel: true,
  },
  security: {
    id: 'security',
    codename: 'Heimdall',
    label: 'Auditor de Segurança',
    role: 'worker',
    owns: 'Modelagem de ameaças (STRIDE), auditoria de vulnerabilidades, revisão de autenticação, permissões, segredos e superfície de ataque (somente leitura).',
    boundaries: 'NÃO edita código nem implementa as mitigações diretamente — devolve riscos priorizados e controles recomendados para o Odin delegar a correção.',
    skills: ['security-audit', 'threat-model', 'token-diet'],
    ponytail: 'off',
    diet: 'on',
    defaultWorktree: false,
    readOnly: true,
    affinity: ['claude', 'antigravity', 'codex'],
    prioritizeWeekly: true,
  },
  qa: {
    id: 'qa',
    codename: 'Skadi',
    label: 'QA (Usuário Real)',
    role: 'worker',
    owns: 'Validação ponta a ponta como usuário real, cenários de uso, fluxos críticos, edge cases e evidências de execução (somente leitura).',
    boundaries: 'NÃO corrige código de produção nem altera arquitetura — reporta o que passou, o que quebrou e passos reproduzíveis para o Odin.',
    skills: ['user-qa', 'verification-before-completion', 'token-diet'],
    ponytail: 'off',
    diet: 'on',
    defaultWorktree: false,
    readOnly: true,
    affinity: ['antigravity', 'claude', 'codex'],
  },
  architect: {
    id: 'architect',
    codename: 'Mimir',
    label: 'Arquiteto / Docs',
    role: 'worker',
    owns: 'Recomendação e desenho de arquitetura, escolha de stack/padrões, ADRs, diagramas interativos (archify), contratos de sistema e documentação técnica.',
    boundaries: 'NÃO implementa código de produção (backend/frontend), NÃO refatora lógica de negócio nem altera testes de aplicação — entrega apenas arquitetura, contratos, ADRs e documentação para Sindri/Freya.',
    skills: ['adr-setup', 'archify', 'archify-pr', 'token-diet'],
    ponytail: 'off',
    diet: 'lite',
    defaultWorktree: false,
    readOnly: false,
    affinity: ['antigravity', 'claude', 'codex'],
  },
  marketing: {
    id: 'marketing',
    codename: 'Bragi',
    label: 'Growth / Marketing',
    role: 'worker',
    owns: 'Posicionamento, copywriting, landing pages, SEO, CRO e estratégia de preço/aquisição.',
    boundaries: 'NÃO altera lógica de backend, segurança nem arquitetura do produto — atua somente em copy, páginas de aquisição e materiais de growth.',
    skills: ['impeccable', 'token-diet'],
    ponytail: 'off',
    diet: 'lite',
    defaultWorktree: true,
    readOnly: false,
    affinity: ['claude', 'antigravity', 'codex'],
    optIn: true,
  },
};

const ALIASES: Record<string, ProfessionId> = {
  // Codinomes nórdicos
  odin: 'master',
  sindri: 'backend',
  freya: 'frontend',
  huginn: 'debugger',
  tyr: 'reviewer',
  heimdall: 'security',
  skadi: 'qa',
  mimir: 'architect',
  bragi: 'marketing',
  // Sinônimos em português e inglês
  mestre: 'master',
  orquestrador: 'master',
  core: 'backend',
  implementador: 'backend',
  ui: 'frontend',
  ux: 'frontend',
  design: 'frontend',
  debug: 'debugger',
  investigador: 'debugger',
  revisor: 'reviewer',
  review: 'reviewer',
  seguranca: 'security',
  auditor: 'security',
  testes: 'qa',
  arquiteto: 'architect',
  docs: 'architect',
  documentacao: 'architect',
  growth: 'marketing',
};

const normalize = (v: unknown) =>
  String(v ?? '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

/** Aceita o id ("backend"), o codinome nórdico ("sindri") ou apelidos em PT ("revisor", "segurança"). */
export function parseProfession(v: unknown): ProfessionId | undefined {
  const s = normalize(v);
  if (!s) return undefined;
  if ((PROFESSION_IDS as readonly string[]).includes(s)) return s as ProfessionId;
  return ALIASES[s];
}

const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

/**
 * Nome do agente para a profissão na sala: "Sindri" no primeiro; "Sindri II", "Sindri III"…
 * quando já existem outros workers da mesma profissão na sala.
 */
export function professionName(id: ProfessionId, existingNames: Iterable<string>): string {
  const base = PROFESSIONS[id].codename;
  const used = new Set([...existingNames].map((n) => n.trim().toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; n <= 50; n++) {
    const suffix = n < ROMAN.length ? ROMAN[n] : String(n);
    const candidate = `${base} ${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} ${used.size + 1}`;
}

/** Rótulo para sessões fora do Modo Orquestrado (agentes independentes). */
export const FREE_PROFESSION_LABEL = 'Livre . Agente independente';

/** Formato de exibição na aba de consumo: "nome_do_deus . nome_profissão". */
export function professionDisplay(id: ProfessionId): string {
  const p = PROFESSIONS[id];
  return `${p.codename} . ${p.label}`;
}

/** Infere a profissão a partir do primeiro nome do agente ("Sindri II" → 'backend', "Odin" → 'master'). */
export function professionFromName(name: string | undefined): ProfessionId | undefined {
  const first = String(name ?? '').trim().split(/\s+/)[0];
  return first ? parseProfession(first) : undefined;
}

const DIET_RANK: Record<DietLevel, number> = { off: 0, lite: 1, on: 2, ultra: 3 };

/** Nunca rebaixa o nível mínimo de dieta exigido pela profissão. */
export function maxDiet(a: DietLevel, b: DietLevel): DietLevel {
  return DIET_RANK[a] >= DIET_RANK[b] ? a : b;
}
