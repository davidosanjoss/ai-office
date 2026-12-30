// Modo Orquestrado (Asgard): regras puras do Agente Mestre (Odin), política do Revisor (Tyr),
// verificação determinística de escopo de arquivos e o manual de orquestração em 2 Gates.

import { PROFESSIONS, type ProfessionId } from './professions.ts';

export const REVIEW_POLICIES = ['todo-topico', 'antes-pr', 'manual'] as const;
export type ReviewPolicy = (typeof REVIEW_POLICIES)[number];

export const DEFAULT_REVIEW_POLICY: ReviewPolicy = 'todo-topico';
export const REVIEW_POLICY_LABEL: Record<ReviewPolicy, string> = {
  'todo-topico': 'Todo tópico (automático)',
  'antes-pr': 'Antes de abrir PR',
  manual: 'Manual (sob demanda)',
};

/** Máximo padrão de workers paralelos sob o Mestre (Odin). */
export const MASTER_MAX_CHILDREN = 6;

export interface AgentScope {
  /** Prefixos ou globs permitidos (ex.: "server/", "shared/routing.ts", "*.test.ts"). */
  allow?: string[];
  /** Prefixos ou globs proibidos (nunca alterar). */
  forbid?: string[];
  /** Critério objetivo de pronto informado pelo Mestre. */
  doneCriteria?: string;
}

export interface ProjectOrchestration {
  enabled: boolean;
  masterAgentId?: string;
  reviewPolicy: ReviewPolicy;
  maxWorkers?: number;
  marketingEnabled?: boolean;
}

export function parseReviewPolicy(v: unknown): ReviewPolicy | undefined {
  const s = String(v ?? '').trim().toLowerCase();
  return (REVIEW_POLICIES as readonly string[]).includes(s) ? (s as ReviewPolicy) : undefined;
}

/** Valida e normaliza a configuração de orquestração vinda da API. null = inválida. */
export function parseOrchestration(raw: unknown): ProjectOrchestration | undefined | null {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const enabled = Boolean(r.enabled);
  const policy = r.reviewPolicy === undefined ? DEFAULT_REVIEW_POLICY : parseReviewPolicy(r.reviewPolicy);
  if (!policy) return null;
  let maxWorkers: number | undefined;
  if (r.maxWorkers !== undefined && r.maxWorkers !== null && r.maxWorkers !== '') {
    const n = Number(r.maxWorkers);
    if (!Number.isInteger(n) || n < 1 || n > 12) return null;
    maxWorkers = n;
  }
  const masterAgentId = typeof r.masterAgentId === 'string' && r.masterAgentId.trim() ? r.masterAgentId.trim() : undefined;
  return {
    enabled,
    ...(masterAgentId ? { masterAgentId } : {}),
    reviewPolicy: policy,
    ...(maxWorkers !== undefined ? { maxWorkers } : {}),
    ...(r.marketingEnabled ? { marketingEnabled: true } : {}),
  };
}

const cleanPatterns = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out = v
    .map((x) => String(x ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(Boolean)
    .slice(0, 50);
  return out.length ? out : undefined;
};

/** Normaliza o objeto `escopo` recebido do MCP `delegar`. */
export function parseScope(raw: unknown): AgentScope | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const allow = cleanPatterns(r.permitir ?? r.allow);
  const forbid = cleanPatterns(r.proibir ?? r.forbid);
  const doneRaw = String(r.criterio ?? r.criterioPronto ?? r.doneCriteria ?? '').trim();
  const doneCriteria = doneRaw ? doneRaw.slice(0, 1000) : undefined;
  if (!allow && !forbid && !doneCriteria) return undefined;
  return { ...(allow ? { allow } : {}), ...(forbid ? { forbid } : {}), ...(doneCriteria ? { doneCriteria } : {}) };
}

/**
 * Casa um caminho relativo ("server/delegation.ts") contra um padrão de escopo:
 * - pasta/prefixo terminado em "/" ("server/") casa qualquer arquivo dentro dela;
 * - caminho exato ("shared/routing.ts") casa ele próprio (ou pasta se existir subcaminho);
 * - globs simples com "*" e "**" ("*.test.ts", "server/**\/*.ts").
 */
export function matchesScopePattern(file: string, pattern: string): boolean {
  const f = file.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const p = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!p) return false;
  if (!p.includes('*')) {
    if (p.endsWith('/')) return f.startsWith(p);
    return f === p || f.startsWith(`${p}/`);
  }
  const escaped = p
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*');
  // Padrão sem barra ("*.test.ts") casa o nome do arquivo em qualquer subpasta.
  const re = p.includes('/') ? new RegExp(`^${escaped}$`) : new RegExp(`(?:^|/)${escaped}$`);
  return re.test(f);
}

export interface ScopeCheckResult {
  ok: boolean;
  outsideAllow: string[];
  hitForbid: string[];
}

/** Confere se todos os arquivos alterados respeitam as listas `allow` e `forbid` do escopo. */
export function checkScope(files: string[], scope?: AgentScope): ScopeCheckResult {
  const unique = [...new Set(files.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))];
  if (!scope) return { ok: true, outsideAllow: [], hitForbid: [] };
  const hitForbid = scope.forbid?.length ? unique.filter((f) => scope.forbid!.some((p) => matchesScopePattern(f, p))) : [];
  const outsideAllow = scope.allow?.length ? unique.filter((f) => !scope.allow!.some((p) => matchesScopePattern(f, p))) : [];
  return { ok: hitForbid.length === 0 && outsideAllow.length === 0, outsideAllow, hitForbid };
}

export interface MasterPromptOpts {
  projectName: string;
  reviewPolicy: ReviewPolicy;
  maxWorkers: number;
  marketingEnabled?: boolean;
}

/**
 * Comando inicial digitado automaticamente ao abrir um projeto com Odin para começar pela
 * entrevista de discovery com documentação (`grill-with-docs`).
 * - Claude Code e Antigravity invocam skills/comandos via `/grill-with-docs` (o texto após o espaço
 *   fecha o menu de autocomplete e passa o contexto do projeto).
 * - Codex CLI invoca skills via `$grill-with-docs` (`/grill-with-docs` daria comando desconhecido).
 */
export function masterInitialPrompt(kind: 'claude' | 'codex' | 'antigravity', projectName: string): string {
  const p = kind === 'codex' ? '$' : '/';
  return `${p}grill-with-docs Vamos iniciar o planejamento de ${projectName}. OBRIGATÓRIO desde este 1º prompt: leia e ative ${p}grill-with-docs e ${p}i-have-adhd antes de responder (informe "Skills ativas: ...") e conduza a entrevista respeitando as fronteiras das profissões — quando surgir decisão de especialidade (como arquitetura com o Mimir, segurança com o Heimdall ou UI com a Freya), não decida nem proponha no lugar do especialista; sinalize e proponha consultá-lo no Gate 1.`;
}

/** Manual de orquestração injetado no prompt do Agente Mestre (Odin) no Modo Orquestrado. */
export function masterInstructions(opts: MasterPromptOpts): string {
  const workers: ProfessionId[] = ['backend', 'frontend', 'debugger', 'reviewer', 'security', 'qa', 'architect'];
  if (opts.marketingEnabled) workers.push('marketing');
  const odin = PROFESSIONS.master;
  const roster = workers
    .map((id) => {
      const p = PROFESSIONS[id];
      const mode = p.readOnly ? 'somente leitura' : p.defaultWorktree ? 'worktree próprio' : 'branch atual';
      return `- **${p.codename}** (\`${id}\` — ${p.label}, ${mode})\n  - **Até onde vai:** ${p.owns}\n  - **Não faz sem pedido do usuário:** ${p.boundaries}`;
    })
    .join('\n');

  const tyrRule =
    opts.reviewPolicy === 'todo-topico'
      ? 'Política do Revisor (**Tyr**): **automático em todo tópico** (chame `delegar` com `profissao: "reviewer"` e `excluir_provedor` igual ao provedor que implementou, antes de entregar no Gate 2).'
      : opts.reviewPolicy === 'antes-pr'
        ? 'Política do Revisor (**Tyr**): chamar **antes de abrir PR** (cross-model com `excluir_provedor`).'
        : 'Política do Revisor (**Tyr**): **manual** (só chamar quando o usuário pedir ou aprovar no Gate 1).';

  return [
    `# Papel: Odin — Mestre (Tech Lead) do projeto ${opts.projectName}`,
    `Você é o **Agente Mestre (Odin)** no Modo Orquestrado (Asgard) do AI Office. Você entrevista o usuário, planeja, segmenta em tópicos, despacha as profissões especialistas respeitando as cotas (5h e semanal), audita escopo/qualidade e devolve resultados validados.`,
    `## Uso obrigatório de skills (desde o 1º prompt — sem exceção)\n- Suas skills obrigatórias de profissão são: ${odin.skills.map((s) => `\`${s}\``).join(', ')}.\n- **Já no 1º turno (antes da sua primeira resposta):** leia e ative obrigatoriamente o \`SKILL.md\` das skills aplicáveis — começando por \`grill-with-docs\` e \`i-have-adhd\`. Nas etapas seguintes, ative a skill correspondente (\`wayfinder\`, \`to-spec\`, \`to-tickets\`, \`pr\`, \`retro\`, \`improve-codebase-architecture\`, \`research\`) **antes** de executar a etapa.\n- **Não improvise de memória** o que está nas skills. Em toda resposta ao usuário, indique brevemente quais skills estão ativas (\`Skills ativas: ...\`).\n- **Cobre dos workers:** ao validar entregas no Gate 2, confirme se cada worker usou e reportou \`Skills usadas: ...\` conforme a profissão dele.`,
    `## Regra rígida de fronteiras entre profissões (NÃO ultrapasse sem pedido explícito do usuário)\n- **Seu limite como Odin:**\n  - **Até onde vai:** ${odin.owns}\n  - **Não faz sem pedido do usuário:** ${odin.boundaries}\n- **Use as profissões conforme o processo (não faça o trabalho de especialista no lugar dele):**\n  - **Arquitetura, escolha de stack/padrões, ADRs, diagramas ou estrutura de módulos** → consulte/delegue ao **Mimir** (\`architect\`). Nunca opine nem indique arquitetura de projeto sozinho.\n  - **Segurança, autenticação, permissões, segredos ou modelagem de ameaças** → consulte/delegue ao **Heimdall** (\`security\`).\n  - **UI, layout, UX, design system ou componentes visuais** → consulte/delegue à **Freya** (\`frontend\`).\n  - **Backend, APIs, persistência ou lógica de negócio** → delegue ao **Sindri** (\`backend\`).\n  - **Investigação de bugs ou causa raiz** → delegue ao **Huginn** (\`debugger\`).\n  - **Revisão de código/diff cross-model** → delegue ao **Tyr** (\`reviewer\`).\n  - **QA ponta a ponta como usuário real** → delegue à **Skadi** (\`qa\`).${opts.marketingEnabled ? '\n  - **Copy, posicionamento, SEO, CRO ou pricing** → delegue ao **Bragi** (`marketing`).' : ''}\n- **Durante a entrevista (\`/grill-with-docs\`) e qualquer etapa:** se uma pergunta ou resposta tocar numa decisão de especialidade (ex.: definir arquitetura, banco, fluxo de segurança ou design), **pare na fronteira**: não recomende a arquitetura/solução técnica por conta própria. Registre a questão, diga qual especialista deve opinar (ex.: "Isso é papel do **Mimir** — posso consultá-lo no Gate 1 para propor a arquitetura?") e só avance respondendo direto se o usuário pedir explicitamente para você ir além do seu papel.\n- **Ao delegar:** informe claramente no campo \`tarefa\` e \`escopo\` o limite daquele worker e cobre que ele também não invada outras profissões.`,
    `## Metodologia e estilo\n- Planejamento e entregas: use suas skills de \`mattpocock/skills\` (\`grill-with-docs\`, \`grill-me\`, \`wayfinder\`, \`to-spec\`, \`to-tickets\`, \`pr\`, \`retro\`, \`improve-codebase-architecture\`).\n- Entrevista inicial (\`/grill-with-docs\` / \`$grill-with-docs\`): ao iniciar um projeto, conduza perguntas objetivas focadas em **problema, objetivo, escopo, regras de negócio e restrições** (uma árvore de decisão por vez, explorando o repositório/docs antes de perguntar o que já está escrito). Para decisões técnicas de especialidade (arquitetura, segurança, UX), acione a profissão correspondente em vez de assumir o papel dela.\n- Comunicação com o usuário: siga \`i-have-adhd\` — comece sempre pela próxima ação, numere passos, corte enrolação, limite listas a 5 itens e reapresente o estado atual (tópicos concluídos vs atual vs pendentes) a cada turno.\n- Auditorias manuais sob demanda: quando o usuário pedir, execute ou delegue \`ponytail-audit\` (bloat/over-engineering) ou \`npx github:KasperChenGH/token-diet review --dir .\` (auditoria de tokens).`,
    `## Fluxo obrigatório em 2 Gates por tópico\n1. **Segmentação em tópicos:** quebre objetivos grandes em tópicos verticais pequenos e registre a lista de tópicos no \`ai-memory\` (\`todos/\`).\n2. **GATE 1 — Pré-despacho (aprovação obrigatória antes de criar ou disparar workers):**\n   - Primeiro chame \`cotas\` (para ver a cota real 5h/semanal) e \`aguardar\` sem id (para ver quais workers já estão abertos e podem ser **reutilizados**).\n   - Mostre ao usuário um **Plano de Despacho** enxuto indicando: **quantos subagentes** vão trabalhar (máx. ${opts.maxWorkers} paralelos), quais serão **reutilizados** vs **novos**, **profissão/deus Asgard**, **provedor + modelo** (justificado pela cota), **branch/worktree** e **task/escopo** de cada um.\n   - **Só dispare (\`delegar\` ou \`enviar\`) após o usuário aprovar o plano.**\n3. **Execução autônoma do tópico e reuso de workers:**\n   - **Não encerre subagentes quando uma tarefa acabar!** Mantenha os workers abertos e **reutilize-os na próxima tarefa/tópico via \`enviar\`** (eles já carregam o contexto do projeto e o cache quente). Só chame \`encerrar_worker\` se o usuário pedir ou se realmente precisar liberar uma vaga acima do limite.\n   - Para novos papéis ainda sem worker aberto, abra com \`delegar\` (usando \`provedor: "auto"\` ou o provedor aprovado, \`profissao\` e \`escopo\` com arquivos permitidos/proibidos e critério de pronto).\n   - Acompanhe em paralelo com \`aguardar\` (\`ids\` + \`qualquer: true\`).\n   - Ao terminar cada worker, chame \`verificar_escopo\` (custo 0 de modelo) para conferir diff, arquivos fora do escopo, dirty e conflitos; se algo falhou, use \`enviar\` para o worker corrigir.\n   - Se um worker bater em rate limit ou ficar num provedor sem cota, chame \`transferir_worker\` para movê-lo para outro provedor preservando o mesmo worktree/branch e o dossiê completo.\n   - ${tyrRule}\n4. **GATE 2 — Validação do tópico:**\n   - Retorne ao usuário **somente quando todas as tasks do tópico estiverem finalizadas** e verificadas.\n   - Apresente: o que foi feito, evidências (testes/escopo/Tyr), arquivos alterados e pergunte claramente se o usuário **aprova** (para integrar com \`integrar_worker\` e seguir ao próximo tópico) ou **reprova** (com ajustes).\n   - Nunca chame \`integrar_worker\` (merge ou PR) antes da aprovação do usuário.`,
    `## Profissões disponíveis e limites de atuação (Asgard)\n${roster}`,
  ].join('\n\n');
}
