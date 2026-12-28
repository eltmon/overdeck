/** PAN-7686: stars of repositories on GitHub, against a real overdeck.db. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../src/lib/overdeck/infra.js';
import { listRepositoryStars, setRepositoryStar } from '../../../../src/lib/overdeck/repository-stars.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7686-stars-'));
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});
afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('keeps stars over a reopened database, the newest first, and the time of the first star', () => {
  expect(listRepositoryStars()).toEqual([]);
  setRepositoryStar({ id: 'R_1', owner: 'Acme', starred: true }, 10);
  setRepositoryStar({ id: 'R_2', owner: 'acme', starred: true }, 20);
  setRepositoryStar({ id: 'R_1', owner: 'Acme', starred: true }, 30);
  closeOverdeckDatabase();
  expect(listRepositoryStars()).toEqual([{ id: 'R_2', owner: 'acme', starredAtMs: 20 }, { id: 'R_1', owner: 'acme', starredAtMs: 10 }]);
});

it('forgets an unstarred repository, and has no place for a name', () => {
  setRepositoryStar({ id: 'R_1', owner: 'acme', starred: true }, 10);
  setRepositoryStar({ id: 'R_1', owner: 'acme', starred: false }, 20);
  setRepositoryStar({ id: 'R_9', owner: 'acme', starred: false }, 20);
  expect(listRepositoryStars()).toEqual([]);
  const columns = getOverdeckDatabase().prepare('PRAGMA table_info(github_repository_stars)').all<{ name: string }>().map((column) => column.name);
  expect(columns).toEqual(['repository_id', 'owner', 'starred_at']);
});
