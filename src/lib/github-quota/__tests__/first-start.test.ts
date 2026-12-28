import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setGitHubBudgetDoor, type BudgetDoor } from '../budget.js';
import { FIRST_LISTS_WAIT_MS, resetFirstStartForTests, waitsForFirstLists } from '../first-start.js';

const NOW = Date.parse('2026-12-27T12:00:00Z');
let home: string;
const keep = (text: string) => writeFileSync(join(home, 'github-quota', 'kept-membership.json'), text);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'first-start-'));
  mkdirSync(join(home, 'github-quota'));
  vi.stubEnv('OVERDECK_HOME', home);
  setGitHubBudgetDoor({} as BudgetDoor);
  resetFirstStartForTests();
});

afterEach(() => {
  setGitHubBudgetDoor(null);
  resetFirstStartForTests();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('the wait for the first pipeline lists (PAN-7499)', () => {
  it('is over when they are kept, also for the process that did not read them', () => {
    expect(waitsForFirstLists(NOW)).toBe(true);
    keep('{"format":1,"entries":{}}');
    expect(waitsForFirstLists(NOW + 4_000)).toBe(false);
  });

  it('is over after 5 minutes when they never come, and does not begin again', () => {
    expect(waitsForFirstLists(NOW)).toBe(true);
    expect(waitsForFirstLists(NOW + FIRST_LISTS_WAIT_MS - 1)).toBe(true);
    expect(waitsForFirstLists(NOW + FIRST_LISTS_WAIT_MS)).toBe(false);
    expect(waitsForFirstLists(NOW)).toBe(false);
  });

  it.each(['{"format":1,"entries":{"open:o/r":{"mark":"old","value":{},"at":1}}}', 'not JSON'])('never holds a home that has kept lists, however old they are: %s', (text) => {
    keep(text);
    expect(waitsForFirstLists(NOW)).toBe(false);
  });

  it('never holds a command, which has no budget', () => {
    setGitHubBudgetDoor(null);
    expect(waitsForFirstLists(NOW)).toBe(false);
  });
});
