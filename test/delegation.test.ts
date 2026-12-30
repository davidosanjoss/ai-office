import { describe, expect, it } from 'vitest';
import { REPLY_MAX, childText, delegationBrief, delegationPrompt, parseKind, parseProviderChoice } from '../shared/delegation.ts';
import { PROFESSIONS } from '../shared/professions.ts';
import { codexArgs } from '../server/codex.ts';
import type { Agent } from '../shared/types.ts';

describe('delegação entre provedores: o que vai e o que volta', () => {
  const base = {
    parentName: 'Ana',
    parentKind: 'claude' as const,
    project: 'app',
    cwd: '/proj/app',
    task: 'Escreva os testes do parser.',
    prompts: ['primeiro', 'segundo', 'terceiro', `abra um subagente do codex ${'x'.repeat(400)}`],
    todos: ['Parser novo'],
    activity: 'Editando parser.ts',
    nowFile: '/d/salas/r1/agora.md',
    memory: true,
  };

  it('o subagente recebe a tarefa, os 3 últimos pedidos (cortados), as tarefas abertas e onde buscar o resto', () => {
    const text = delegationBrief(base);
    expect(text).toContain('# Tarefa delegada por Ana (Claude Code)');
    expect(text).toContain('## Tarefa\nEscreva os testes do parser.');
    expect(text).not.toContain('- primeiro');
    expect(text).toContain('- segundo');
    expect(text).toMatch(/- abra um subagente do codex x+…\n/);
    expect(text).toContain('- Parser novo');
    expect(text).toContain('memory_query');
    expect(text).toContain('memory_briefing');
    expect(text).toContain('memory_write_page');
    expect(text).toContain('/d/salas/r1/agora.md');
    // Curto: não leva a conversa de quem pediu.
    expect(text.length).toBeLessThan(1500);
    expect(delegationBrief({ ...base, memory: false, prompts: [], todos: [], activity: undefined })).not.toMatch(/memory_query|## A atividade|## Memória/);
    expect(delegationBrief({ ...base, memoryScope: { workspace: 'default', project: 'app' } })).toContain('(workspace `default`, project `app`)');
  });

  it('a mensagem digitada é uma linha só, e os provedores aceitam sinônimos e auto', () => {
    expect(delegationPrompt('Ana')).not.toMatch(/\n/);
    expect(delegationPrompt('Ana').startsWith('[AI Office]')).toBe(true);
    const sindriClaude = delegationPrompt('Odin', PROFESSIONS.backend, 'claude');
    expect(sindriClaude).not.toMatch(/\n/);
    expect(sindriClaude).toContain('OBRIGATÓRIO antes de qualquer ação');
    expect(sindriClaude).toContain('/test-driven-development');
    expect(sindriClaude).toContain('Skills usadas:');
    const sindriCodex = delegationPrompt('Odin', PROFESSIONS.backend, 'codex');
    expect(sindriCodex).toContain('$test-driven-development');
    expect([parseKind('Gemini'), parseKind('codex'), parseKind('claude-code'), parseKind('gpt')]).toEqual(['antigravity', 'codex', 'claude', undefined]);
    expect([parseProviderChoice('auto'), parseProviderChoice('automático'), parseProviderChoice('claude'), parseProviderChoice('gpt')]).toEqual([
      'auto',
      'auto',
      'claude',
      undefined,
    ]);
  });

  it('quando uma profissão Asgard é informada, o briefing injeta papel, skills, ponytail e token-diet', () => {
    const backend = delegationBrief({ ...base, profession: PROFESSIONS.backend, diet: 'ultra' });
    expect(backend).toContain('## Papel e Skills (Asgard)');
    expect(backend).toContain('**Sindri — Engenheiro Backend / Core**');
    expect(backend).toContain('Até onde você vai:');
    expect(backend).toContain('Limite rígido (NÃO ultrapasse sem pedido explícito do usuário):');
    expect(backend).toContain('Uso OBRIGATÓRIO de skills desde o 1º prompt');
    expect(backend).toContain('Skills usadas:');
    expect(backend).toContain('Mimir');
    expect(backend).toContain('`test-driven-development`');
    expect(backend).toContain('Ponytail: modo `full`');
    expect(backend).toContain('Token-diet: modo `ultra`');

    const architect = delegationBrief({ ...base, profession: PROFESSIONS.architect });
    expect(architect).toContain('**Mimir — Arquiteto / Docs**');
    expect(architect).toContain('NÃO implementa código de produção');

    const reviewer = delegationBrief({ ...base, profession: PROFESSIONS.reviewer });
    expect(reviewer).toContain('**Tyr — Revisor (Cross-Model)** (somente leitura');
    expect(reviewer).toContain('`ponytail-review`');
  });

  it('quem pediu lê só o estado e a resposta final, cortada', () => {
    const v = { id: 'c1', name: 'Caio', kind: 'codex' as const, replyFile: '/d/c1-resposta.md' };
    expect(childText({ ...v, state: 'terminou', reply: 'Pronto: 3 testes.' })).toBe('Caio (Codex, id c1) terminou:\n\nPronto: 3 testes.');
    const long = childText({ ...v, state: 'terminou', reply: 'a'.repeat(REPLY_MAX + 50) });
    expect(long.length).toBeLessThan(REPLY_MAX + 200);
    expect(long).toContain('resposta inteira em /d/c1-resposta.md');
    expect(childText({ ...v, state: 'trabalhando', activity: 'Rodando npm test' })).toContain('ainda está trabalhando: Rodando npm test');
    expect(childText({ ...v, state: 'esperando aprovação' })).toContain('aprovar');
    expect(childText({ ...v, state: 'saiu' })).toContain('sem responder');
  });

  it('o Codex abre com o MCP do escritório, com as variáveis explícitas e espera longa', () => {
    const agent = { id: 'cx1', sessionId: '' } as Agent;
    const args = codexArgs(agent, false, undefined, '/d/prompt.md').join(' ');
    expect(args).toMatch(/mcp_servers\.ai-office\.args=\[".*office-mcp\.mjs"\]/);
    expect(args).toContain('mcp_servers.ai-office.env.AI_OFFICE_AGENT_ID="cx1"');
    expect(args).toContain('mcp_servers.ai-office.tool_timeout_sec=300');
  });
});
