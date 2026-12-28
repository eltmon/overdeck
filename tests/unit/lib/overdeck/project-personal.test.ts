/** PAN-7679 WI-1: the stars and the last use of projects, against a real overdeck.db. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase } from '../../../../src/lib/overdeck/infra.js';
import { listProjectPersonal, noteProjectsUsed, setProjectStar } from '../../../../src/lib/overdeck/project-personal.js';

const NOW = 1_800_000_000_000;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7679-store-'));
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});
afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('project-personal', () => {
  it('keeps a star across a reopened database, and starring twice keeps the first time', () => {
    expect(listProjectPersonal()).toEqual([]);
    setProjectStar('demo', true, NOW);
    setProjectStar('demo', true, NOW + 5_000);
    closeOverdeckDatabase();
    expect(listProjectPersonal()).toEqual([{ key: 'demo', starredAtMs: NOW, lastUsedAtMs: null }]);
  });

  it('unstars without touching the last use, and unstarring an unknown project stores nothing', () => {
    noteProjectsUsed(['demo'], NOW);
    setProjectStar('demo', true, NOW);
    setProjectStar('demo', false, NOW + 1);
    setProjectStar('other', false, NOW + 1);
    expect(listProjectPersonal()).toEqual([{ key: 'demo', starredAtMs: null, lastUsedAtMs: NOW }]);
  });

  it('stamps the last use at most once a minute, for each project on its own', () => {
    setProjectStar('a', true, NOW);
    noteProjectsUsed(['a'], NOW);
    noteProjectsUsed(['a', 'b'], NOW + 59_999);
    expect(listProjectPersonal()).toEqual([
      { key: 'a', starredAtMs: NOW, lastUsedAtMs: NOW },
      { key: 'b', starredAtMs: null, lastUsedAtMs: NOW + 59_999 },
    ]);
    noteProjectsUsed(['a'], NOW + 60_000);
    expect(listProjectPersonal()[0]).toEqual({ key: 'a', starredAtMs: NOW, lastUsedAtMs: NOW + 60_000 });
    noteProjectsUsed([], NOW + 900_000);
    expect(listProjectPersonal()).toHaveLength(2);
  });
});
