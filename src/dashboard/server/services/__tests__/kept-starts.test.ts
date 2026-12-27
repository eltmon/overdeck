/** PAN-7440: the rule for the first run after a start, and the store behind it. */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KeptAnswers } from '../../../../lib/kept-answers.js';
import { firstDelayMs, forgetStart, keepStart, keptStart, setKeptStarts } from '../kept-starts.js';

const NOW = 1_000_000_000;

describe('firstDelayMs', () => {
  it.each([
    ['nothing kept: the boot delay', null, 60_000],
    ['not due yet: what is left of the interval', NOW - 300_000, 600_000],
    ['due within the boot delay: the boot delay', NOW - 890_000, 60_000],
    ['overdue: the boot delay', NOW - 90_000_000, 60_000],
    ['ended just now: one interval', NOW, 900_000],
    ['the clock was set back: the boot delay', NOW + 1, 60_000],
  ])('%s', (_case, lastEndAt, expected) => {
    expect(firstDelayMs({ lastEndAt, intervalMs: 900_000, bootDelayMs: 60_000, now: NOW })).toBe(expected);
  });

  it('keeps the boot delay when the interval is shorter', () => {
    expect(firstDelayMs({ lastEndAt: NOW, intervalMs: 1_000, bootDelayMs: 5_000, now: NOW })).toBe(5_000);
  });
});

describe('kept starts', () => {
  let home: string | null = null;
  afterEach(() => {
    setKeptStarts(null);
    if (home) rmSync(home, { recursive: true, force: true });
    home = null;
  });

  it('gives a value back for its own mark only, until it is forgotten', async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-kept-starts-'));
    const store = new KeptAnswers<unknown>('starts', { path: join(home, 'kept-starts.json') });
    setKeptStarts(store);
    keepStart('vault-sync', 'a', { n: 1 });
    expect(keptStart('vault-sync', 'a')?.value).toEqual({ n: 1 });
    expect(keptStart('vault-sync', 'b')).toBeNull();
    forgetStart('vault-sync');
    expect(keptStart('vault-sync', 'a')).toBeNull();
    await store.flush();
  });

  it('keeps nothing without a store, as in a peer dashboard', () => {
    keepStart('vault-sync', 'a', 1);
    expect(keptStart('vault-sync', 'a')).toBeNull();
  });
});
