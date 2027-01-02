import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { noteStrikeMergedByPerson, strikeMergedByPerson } from '../strike-person-merges.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'strike-person-merges-'));
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('the strikes a person merged (PAN-8472)', () => {
  it('records a strike merge that a person started, for that pull request only', () => {
    noteStrikeMergedByPerson('pan-9', { kind: 'strike', byPerson: true }, 44);

    expect(strikeMergedByPerson('PAN-9', 44)).toBe(true);
    expect(strikeMergedByPerson('PAN-9', 45)).toBe(false);
    expect(strikeMergedByPerson('PAN-10', 44)).toBe(false);
  });

  it('records nothing for a merge that no person started', () => {
    noteStrikeMergedByPerson('PAN-9', { kind: 'strike' }, 44);
    noteStrikeMergedByPerson('PAN-9', { kind: 'normal', byPerson: true }, 44);
    noteStrikeMergedByPerson('PAN-9', { kind: 'strike', byPerson: true }, undefined);

    expect(strikeMergedByPerson('PAN-9', 44)).toBe(false);
  });
});
