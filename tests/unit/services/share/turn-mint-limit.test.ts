/**
 * PAN-5701: Shared Sessions TURN mints are limited per GitHub user across rooms.
 */
import { describe, expect, it } from 'vitest';
import { turnMintAllowed } from '../../../../services/share/src/turn-mint-limit.ts';

function limiter(allow: (key: string) => boolean) {
  const keys: string[] = [];
  return { keys, binding: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: allow(key) }; } } as unknown as RateLimit };
}

describe('share turnMintAllowed (PAN-5701)', () => {
  it('keys the limit by GitHub user and follows its answer', async () => {
    const l = limiter((key) => key !== 'gh:2');
    expect(await turnMintAllowed(l.binding, 1)).toBe(true);
    expect(await turnMintAllowed(l.binding, 2)).toBe(false);
    expect(l.keys).toEqual(['gh:1', 'gh:2']);
  });

  it('allows when unbound or when the binding fails', async () => {
    expect(await turnMintAllowed(undefined, 1)).toBe(true);
    const failing = { limit: async () => { throw new Error('down'); } } as unknown as RateLimit;
    expect(await turnMintAllowed(failing, 1)).toBe(true);
  });
});
