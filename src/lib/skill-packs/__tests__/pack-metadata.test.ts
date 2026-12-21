import { describe, expect, it } from 'vitest';
import { KNOWN_PACKS } from '../adapters.js';
import { packMetadata, resolvePackAlias, resolvePackAliasFrom } from '../pack-metadata.js';

describe('KNOWN_PACKS metadata (PAN-6152)', () => {
  it('gives every known pack a display name, author, summary and at least one alias', () => {
    for (const [id, pack] of Object.entries(KNOWN_PACKS)) {
      expect(pack.displayName?.trim(), id).toBeTruthy();
      expect(pack.author?.trim(), id).toBeTruthy();
      expect(pack.summary?.trim(), id).toBeTruthy();
      expect(pack.aliases?.length ?? 0, id).toBeGreaterThan(0);
    }
  });

  it('names poteto as the pstack author and alias', () => {
    expect(KNOWN_PACKS['pstack']?.author).toBe('poteto');
    expect(KNOWN_PACKS['pstack']?.aliases).toContain('poteto');
  });

  it('never gives one pack an alias that is another pack id or alias', () => {
    const entries = Object.entries(KNOWN_PACKS);
    for (const [id, pack] of entries) {
      for (const alias of pack.aliases ?? []) {
        const lower = alias.toLowerCase();
        for (const [otherId, other] of entries) {
          if (otherId === id) continue;
          expect(lower, `${id} alias ${alias} vs ${otherId}`).not.toBe(otherId.toLowerCase());
          expect((other.aliases ?? []).map((value) => value.toLowerCase()), `${id} alias ${alias}`).not.toContain(lower);
        }
      }
    }
  });
});

describe('packMetadata', () => {
  it('returns the known fields for pstack', () => {
    expect(packMetadata('pstack')).toMatchObject({ displayName: 'pstack', author: 'poteto' });
    expect(packMetadata('pstack').aliases).toContain('poteto');
  });

  it('returns nulls and [] for a pack outside KNOWN_PACKS', () => {
    expect(packMetadata('impeccable')).toEqual({ displayName: null, author: null, aliases: [], summary: null });
    expect(packMetadata('toString')).toEqual({ displayName: null, author: null, aliases: [], summary: null });
  });
});

describe('resolvePackAlias (D-4)', () => {
  it('resolves an alias or author to the registered pack, case-insensitive', () => {
    expect(resolvePackAlias('poteto', ['pstack'])).toEqual({ ok: true, id: 'pstack' });
    expect(resolvePackAlias('Poteto', ['pstack'])).toEqual({ ok: true, id: 'pstack' });
    expect(resolvePackAlias('heygen', ['hyperframes', 'pstack'])).toEqual({ ok: true, id: 'hyperframes' });
  });

  it('lets an exact pack id win', () => {
    expect(resolvePackAlias('pstack', ['pstack'])).toEqual({ ok: true, id: 'pstack' });
    expect(resolvePackAlias('impeccable', ['impeccable'])).toEqual({ ok: true, id: 'impeccable' });
  });

  it('resolves Theo Browne and the t3 aliases to tstack (PAN-6964)', () => {
    for (const name of ['theo', 'T3', 't3dotgg', 'tstack', 'Theo Browne']) {
      expect(resolvePackAlias(name, ['tstack', 'pstack']), name).toEqual({ ok: true, id: 'tstack' });
    }
  });

  it('answers none when no registered pack has the name', () => {
    expect(resolvePackAlias('poteto', [])).toEqual({ ok: false, reason: 'none', candidates: [] });
    expect(resolvePackAlias('nobody', ['pstack'])).toEqual({ ok: false, reason: 'none', candidates: [] });
  });

  it('answers ambiguous when two registered packs share an author', () => {
    const table = { a: { author: 'Same Person', aliases: ['a-alias'] }, b: { author: 'same person' } };
    expect(resolvePackAliasFrom('Same Person', ['a', 'b'], table)).toEqual({
      ok: false,
      reason: 'ambiguous',
      candidates: ['a', 'b'],
    });
    expect(resolvePackAliasFrom('a-alias', ['a', 'b'], table)).toEqual({ ok: true, id: 'a' });
  });
});
