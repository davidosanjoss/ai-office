// Delegação entre provedores: um agente (Claude, Codex ou Antigravity) abre outro, de qualquer
// provedor, para fazer uma tarefa. O que vai e volta é pouco, para não inflar as duas sessões:
// o subagente recebe a tarefa e um resumo curto da atividade de quem pediu (o resto ele busca no
// ai-memory e no quadro da sala, se precisar); quem pediu recebe só a resposta final.

import type { AgentScope } from './orchestration.ts';
import type { DietLevel, Profession } from './professions.ts';

export type DelegateKind = 'claude' | 'codex' | 'antigravity';
export type ProviderChoice = DelegateKind | 'auto';
export const DELEGATE_KINDS: DelegateKind[] = ['claude', 'codex', 'antigravity'];

export const KIND_LABEL: Record<DelegateKind, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity (Gemini)' };

/** Subagentes abertos ao mesmo tempo por um agente: cada um gasta tokens do provedor dele. */
export const MAX_CHILDREN = 3;
/** Até onde vai a cadeia (quem pediu → subagente → sub-subagente). */
export const MAX_DEPTH = 2;
/** Espera do `aguardar`: o fetch do Node desiste de uma resposta depois de 300 s. */
export const WAIT_DEFAULT_S = 50;
export const WAIT_MAX_S = 240;
/** Resposta devolvida a quem pediu; a inteira fica num arquivo. */
export const REPLY_MAX = 6000;

/** Aceita "gemini" e "claude-code" como sinônimos, sem diferença de maiúsculas. */
export function parseKind(v: unknown): DelegateKind | undefined {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'gemini' || s === 'agy') return 'antigravity';
  if (s === 'claude-code' || s === 'claude code') return 'claude';
  return (DELEGATE_KINDS as string[]).includes(s) ? (s as DelegateKind) : undefined;
}

/** Como parseKind, mas também aceita "auto" (roteamento pela cota 5h/semanal). */
export function parseProviderChoice(v: unknown): ProviderChoice | undefined {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'auto' || s === 'automatico' || s === 'automático') return 'auto';
  return parseKind(v);
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface BriefInput {
  parentName: string;
  parentKind: DelegateKind;
  project: string;
  cwd: string;
  task: string;
  /** Pedidos recentes de quem pediu (os últimos primeiro a sair). */
  prompts: string[];
  todos: string[];
  activity?: string;
  branch?: string;
  nowFile: string;
  memory: boolean;
  /** Escopo do projeto no ai-memory (passado explicitamente para clientes estáticos como Codex/Antigravity). */
  memoryScope?: { workspace: string; project: string };
  /** Profissão Asgard quando o subagente atua no Modo Orquestrado. */
  profession?: Profession;
  /** Nível de token-diet ajustado pela pressão de cota do provedor escolhido. */
  diet?: DietLevel;
  /** Escopo obrigatório (arquivos permitidos/proibidos e critério de pronto). */
  scope?: AgentScope;
}

/** O que o subagente recebe no começo da sessão: a tarefa e um resumo curto de quem pediu. */
export function delegationBrief(b: BriefInput): string {
  const out = [
    `# Tarefa delegada por ${b.parentName} (${KIND_LABEL[b.parentKind]})`,
    `Você é um subagente aberto pelo AI Office a pedido de ${b.parentName}, que trabalha no projeto ${b.project} (\`${b.cwd}\`${b.branch ? `, branch ${b.branch}` : ''}). Faça só esta tarefa. Ao terminar, responda com o resultado em poucas linhas (o que fez, os arquivos, o que ficou pendente): essa resposta final é o que volta para ${b.parentName}.`,
    `## Tarefa\n${b.task.trim()}`,
  ];
  if (b.profession) {
    const rules: string[] = [
      `Papel: **${b.profession.codename} — ${b.profession.label}**${b.profession.readOnly ? ' (somente leitura: NÃO edite arquivos; devolva achados e correções sugeridas)' : ''}.`,
      `Até onde você vai: ${b.profession.owns}`,
      `Limite rígido (NÃO ultrapasse sem pedido explícito do usuário): ${b.profession.boundaries}`,
      `Uso OBRIGATÓRIO de skills desde o 1º prompt (sem pular): ANTES de explorar código, editar arquivos ou responder, leia o \`SKILL.md\` e ative suas skills de profissão: ${b.profession.skills.map((s) => `\`${s}\``).join(', ')}. Não improvise de memória o que está nas skills.`,
      `Na resposta final para ${b.parentName}, inclua obrigatoriamente uma linha \`Skills usadas: <lista>\`.`,
    ];
    if (b.profession.ponytail !== 'off') rules.push(`Ponytail: modo \`${b.profession.ponytail}\` (mínimo necessário, sem over-engineering).`);
    const diet = b.diet ?? b.profession.diet;
    if (diet !== 'off') rules.push(`Token-diet: modo \`${diet}\` (seja conciso e evite ler arquivos inteiros sem necessidade).`);
    out.push(`## Papel e Skills (Asgard)\n${rules.map((r) => `- ${r}`).join('\n')}`);
  } else if (b.diet && b.diet !== 'off') {
    out.push(`## Economia de cota\n- Token-diet ativo em modo \`${b.diet}\`: seja telegráfico e economize leituras de contexto.`);
  }
  if (b.scope) {
    const lines: string[] = [];
    if (b.scope.allow?.length) lines.push(`- Só altere arquivos dentro de: ${b.scope.allow.map((p) => `\`${p}\``).join(', ')}.`);
    if (b.scope.forbid?.length) lines.push(`- Não toque em: ${b.scope.forbid.map((p) => `\`${p}\``).join(', ')}.`);
    if (b.scope.doneCriteria) lines.push(`- Critério de pronto: ${b.scope.doneCriteria}`);
    if (lines.length) out.push(`## Escopo obrigatório\n${lines.join('\n')}`);
  }
  const act: string[] = [];
  const prompts = b.prompts.slice(-3).map((p) => cut(p.replace(/\s+/g, ' ').trim(), 300)).filter(Boolean);
  if (prompts.length) act.push(`Pedidos recentes que ${b.parentName} recebeu:\n${prompts.map((p) => `- ${p}`).join('\n')}`);
  const todos = b.todos.slice(0, 8).map((t) => cut(t, 160));
  if (todos.length) act.push(`Tarefas abertas de ${b.parentName}:\n${todos.map((t) => `- ${t}`).join('\n')}`);
  if (b.activity) act.push(`Fazendo agora: ${cut(b.activity, 160)}`);
  if (act.length) out.push(`## A atividade de ${b.parentName} (resumo do escritório)\n${act.join('\n\n')}`);
  if (b.memory) {
    const scope = b.memoryScope ? ` (workspace \`${b.memoryScope.workspace}\`, project \`${b.memoryScope.project}\`)` : '';
    out.push(
      `## Memória compartilhada (ai-memory)${scope}\n` +
        `- Antes de agir: busque documentação, decisões, armadilhas e a fazeres com \`memory_briefing\` / \`memory_query\` / \`memory_read_page\`.\n` +
        `- Ao terminar: atualize no ai-memory (\`memory_patch_page\` / \`memory_write_page\`, com \`# Título\` no topo do \`body\` e sem \`title\`) decisões, docs, armadilhas e o que ficou nos a fazeres.`,
    );
  }
  out.push(`O quadro da sala (\`${b.nowFile}\`) diz o que cada agente está fazendo. Não leia a conversa de ${b.parentName}.`);
  return out.join('\n\n');
}

/** A mensagem que o escritório digita no terminal do subagente (uma linha só). */
export function delegationPrompt(parentName: string, profession?: Profession, kind?: DelegateKind): string {
  if (!profession) {
    return `[AI Office] Faça a tarefa que ${parentName} delegou a você: ela está no contexto desta sessão. Termine respondendo o resultado em poucas linhas.`;
  }
  const prefix = kind === 'codex' ? '$' : '/';
  const skills = profession.skills.map((s) => `${prefix}${s}`).join(', ');
  return `[AI Office] Faça a tarefa que ${parentName} delegou a você (no contexto desta sessão). OBRIGATÓRIO antes de qualquer ação: leia e ative suas skills de ${profession.codename} (${skills}) e respeite o limite da sua profissão. Termine resumindo resultado, arquivos e "Skills usadas: ...".`;
}

export type ChildState = 'trabalhando' | 'terminou' | 'esperando aprovação' | 'saiu';

export interface ChildView {
  id: string;
  name: string;
  kind: DelegateKind;
  state: ChildState;
  activity?: string;
  reply?: string;
  replyFile?: string;
}

/** O que quem pediu lê: o estado e, se terminou, só a resposta final (cortada; a inteira num arquivo). */
export function childText(c: ChildView): string {
  const who = `${c.name} (${KIND_LABEL[c.kind]}, id ${c.id})`;
  if (c.state === 'terminou' || (c.state === 'saiu' && c.reply)) {
    const reply = c.reply ?? '';
    const body = reply.length > REPLY_MAX ? `${reply.slice(0, REPLY_MAX)}\n\n… (resposta inteira em ${c.replyFile})` : reply;
    return `${who} ${c.state === 'saiu' ? 'saiu do escritório; a última resposta foi' : 'terminou'}:\n\n${body || '(sem texto na resposta)'}`;
  }
  if (c.state === 'saiu') return `${who} saiu do escritório sem responder.`;
  if (c.state === 'esperando aprovação') return `${who} está esperando o usuário aprovar algo no escritório. Avise o usuário e chame aguardar de novo.`;
  return `${who} ainda está trabalhando${c.activity ? `: ${cut(c.activity, 160)}` : ''}. Chame aguardar de novo para esperar mais.`;
}
