import { describe, expect, it } from 'vitest';
import { FREE_PROFESSION_LABEL, PROFESSIONS, PROFESSION_IDS, maxDiet, parseProfession, professionDisplay, professionFromName, professionName } from '../shared/professions.ts';

describe('profissões Asgard', () => {
  it('define todas as 9 profissões com codinomes nórdicos únicos e regras corretas', () => {
    expect(PROFESSION_IDS).toHaveLength(9);
    const codenames = new Set(PROFESSION_IDS.map((id) => PROFESSIONS[id].codename));
    expect(codenames.size).toBe(9);

    expect(PROFESSIONS.master.codename).toBe('Odin');
    expect(PROFESSIONS.master.role).toBe('master');
    expect(PROFESSIONS.master.skills).toContain('grill-me');
    expect(PROFESSIONS.master.skills).toContain('i-have-adhd');

    expect(PROFESSIONS.backend).toMatchObject({ codename: 'Sindri', ponytail: 'full', defaultWorktree: true, readOnly: false });
    expect(PROFESSIONS.backend.skills).toContain('test-driven-development');
    expect(PROFESSIONS.frontend).toMatchObject({ codename: 'Freya', ponytail: 'lite', defaultWorktree: true, readOnly: false });
    expect(PROFESSIONS.frontend.skills).toContain('impeccable');
    expect(PROFESSIONS.reviewer).toMatchObject({ codename: 'Tyr', readOnly: true, defaultWorktree: false, preferCrossModel: true });
    expect(PROFESSIONS.security).toMatchObject({ codename: 'Heimdall', readOnly: true, prioritizeWeekly: true });
    expect(PROFESSIONS.qa).toMatchObject({ codename: 'Skadi', readOnly: true });
    expect(PROFESSIONS.architect).toMatchObject({ codename: 'Mimir' });
    expect(PROFESSIONS.marketing).toMatchObject({ codename: 'Bragi', optIn: true });

    // Todas as profissões têm fronteiras explícitas ("até onde vai" e "não faz sem pedido do usuário").
    for (const id of PROFESSION_IDS) {
      expect(PROFESSIONS[id].owns.length).toBeGreaterThan(20);
      expect(PROFESSIONS[id].boundaries).toContain('NÃO');
    }
  });

  it('aceita ids, codinomes nórdicos e apelidos em português (com ou sem acento)', () => {
    expect(parseProfession('backend')).toBe('backend');
    expect(parseProfession('Sindri')).toBe('backend');
    expect(parseProfession('Freya')).toBe('frontend');
    expect(parseProfession('ui')).toBe('frontend');
    expect(parseProfession('revisor')).toBe('reviewer');
    expect(parseProfession('Tyr')).toBe('reviewer');
    expect(parseProfession('segurança')).toBe('security');
    expect(parseProfession('Heimdall')).toBe('security');
    expect(parseProfession('documentação')).toBe('architect');
    expect(parseProfession('Odin')).toBe('master');
    expect(parseProfession('pirata')).toBeUndefined();
    expect(parseProfession('')).toBeUndefined();
  });

  it('numera workers paralelos da mesma profissão com algarismos romanos', () => {
    expect(professionName('backend', [])).toBe('Sindri');
    expect(professionName('backend', ['Odin', 'Freya'])).toBe('Sindri');
    expect(professionName('backend', ['Sindri'])).toBe('Sindri II');
    expect(professionName('backend', ['sindri', 'Sindri II'])).toBe('Sindri III');
    expect(professionName('backend', ['Sindri', 'Sindri III'])).toBe('Sindri II');
  });

  it('maxDiet nunca rebaixa o nível de dieta', () => {
    expect(maxDiet('off', 'lite')).toBe('lite');
    expect(maxDiet('on', 'lite')).toBe('on');
    expect(maxDiet('on', 'ultra')).toBe('ultra');
  });

  it('formata o rótulo da aba de consumo como "nome_do_deus . nome_profissão" e infere profissão pelo nome', () => {
    expect(professionDisplay('master')).toBe('Odin . Mestre (Tech Lead)');
    expect(professionDisplay('backend')).toBe('Sindri . Engenheiro Backend / Core');
    expect(professionDisplay('frontend')).toBe('Freya . Engenheiro Frontend / UI');
    expect(professionDisplay('reviewer')).toBe('Tyr . Revisor (Cross-Model)');
    expect(FREE_PROFESSION_LABEL).toBe('Livre . Agente independente');

    expect(professionFromName('Odin')).toBe('master');
    expect(professionFromName('Sindri II')).toBe('backend');
    expect(professionFromName('Ana')).toBeUndefined();
  });
});
