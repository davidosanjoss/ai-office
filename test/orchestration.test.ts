import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REVIEW_POLICY,
  MASTER_MAX_CHILDREN,
  checkScope,
  masterInitialPrompt,
  masterInstructions,
  matchesScopePattern,
  parseOrchestration,
  parseReviewPolicy,
  parseScope,
} from '../shared/orchestration.ts';

describe('orquestração (Modo Orquestrado / Odin)', () => {
  it('valida política do Revisor (Tyr) e configuração de orquestração', () => {
    expect(parseReviewPolicy('todo-topico')).toBe('todo-topico');
    expect(parseReviewPolicy('ANTES-PR')).toBe('antes-pr');
    expect(parseReviewPolicy('manual')).toBe('manual');
    expect(parseReviewPolicy('sempre')).toBeUndefined();

    expect(parseOrchestration(undefined)).toBeUndefined();
    expect(parseOrchestration({ enabled: true })).toEqual({ enabled: true, reviewPolicy: DEFAULT_REVIEW_POLICY });
    expect(parseOrchestration({ enabled: true, reviewPolicy: 'antes-pr', maxWorkers: 4, marketingEnabled: true, masterAgentId: 'a1' })).toEqual({
      enabled: true,
      masterAgentId: 'a1',
      reviewPolicy: 'antes-pr',
      maxWorkers: 4,
      marketingEnabled: true,
    });
    expect(parseOrchestration({ enabled: true, reviewPolicy: 'x' })).toBeNull();
    expect(parseOrchestration({ enabled: true, maxWorkers: 99 })).toBeNull();
  });

  it('normaliza escopo vindo do MCP e casa arquivos contra pastas, caminhos exatos e globs', () => {
    expect(parseScope({ permitir: ['./server/', 'shared/routing.ts'], proibir: ['server/app.ts'], criterio: 'npm test verde' })).toEqual({
      allow: ['server/', 'shared/routing.ts'],
      forbid: ['server/app.ts'],
      doneCriteria: 'npm test verde',
    });
    expect(parseScope({})).toBeUndefined();

    expect(matchesScopePattern('server/delegation.ts', 'server/')).toBe(true);
    expect(matchesScopePattern('shared/routing.ts', 'shared/routing.ts')).toBe(true);
    expect(matchesScopePattern('test/routing.test.ts', '*.test.ts')).toBe(true);
    expect(matchesScopePattern('server/sub/a.ts', 'server/**/*.ts')).toBe(true);
    expect(matchesScopePattern('web/main.ts', 'server/')).toBe(false);
    expect(matchesScopePattern('server\\delegation.ts', 'server/')).toBe(true);
  });

  it('detecta arquivos fora do permitido e arquivos em área proibida', () => {
    const scope = { allow: ['server/', '*.test.ts'], forbid: ['server/app.ts'] };
    expect(checkScope(['server/delegation.ts', 'test/routing.test.ts'], scope)).toEqual({ ok: true, outsideAllow: [], hitForbid: [] });
    expect(checkScope(['server/app.ts', 'README.md', 'server/delegation.ts'], scope)).toEqual({
      ok: false,
      outsideAllow: ['README.md'],
      hitForbid: ['server/app.ts'],
    });
    expect(checkScope(['qualquer.ts'], undefined)).toEqual({ ok: true, outsideAllow: [], hitForbid: [] });
  });

  it('gera manual do Odin com mattpocock, i-have-adhd, 2 Gates, política do Tyr e Bragi opt-in', () => {
    const base = masterInstructions({ projectName: 'ai-office', reviewPolicy: 'todo-topico', maxWorkers: MASTER_MAX_CHILDREN });
    expect(base).toContain('# Papel: Odin — Mestre (Tech Lead) do projeto ai-office');
    expect(base).toContain('mattpocock/skills');
    expect(base).toContain('i-have-adhd');
    expect(base).toContain('GATE 1 — Pré-despacho');
    expect(base).toContain('GATE 2 — Validação do tópico');
    expect(base).toContain('Não encerre subagentes quando uma tarefa acabar');
    expect(base).toContain('reutilize-os na próxima tarefa/tópico via `enviar`');
    expect(base).toContain('transferir_worker');
    expect(base).toContain('automático em todo tópico');
    expect(base).toContain('Uso obrigatório de skills (desde o 1º prompt');
    expect(base).toContain('Skills ativas:');
    expect(base).toContain('Regra rígida de fronteiras entre profissões');
    expect(base).toContain('consulte/delegue ao **Mimir**');
    expect(base).toContain('Nunca opine nem indique arquitetura de projeto sozinho');
    expect(base).toContain('**Sindri**');
    expect(base).toContain('**Até onde vai:**');
    expect(base).toContain('**Não faz sem pedido do usuário:**');
    expect(base).not.toContain('**Bragi**');

    const withMkt = masterInstructions({ projectName: 'saas', reviewPolicy: 'antes-pr', maxWorkers: 4, marketingEnabled: true });
    expect(withMkt).toContain('antes de abrir PR');
    expect(withMkt).toContain('**Bragi**');
  });

  it('monta o comando inicial de entrevista (/grill-with-docs no Claude/Antigravity e $grill-with-docs no Codex)', () => {
    expect(masterInitialPrompt('claude', 'ai-office')).toMatch(/^\/grill-with-docs .*ai-office.*\/i-have-adhd.*Mimir/);
    expect(masterInitialPrompt('antigravity', 'ai-office')).toMatch(/^\/grill-with-docs .*ai-office.*\/i-have-adhd.*Mimir/);
    expect(masterInitialPrompt('codex', 'ai-office')).toMatch(/^\$grill-with-docs .*ai-office.*\$i-have-adhd.*Mimir/);
  });
});
