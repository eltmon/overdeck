import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parsePullRequestRef, type ParsedPullRequestRef } from '@overdeck/contracts';
import type { GlabMrRow } from '../../../../lib/overdeck/gitlab-mr-listing.js';
import type { TicketWorkSource } from '../../../../lib/tickets/ticket-work-search.js';
import {
  _resetRegisteredRepositoriesForTests,
  readRegisteredMergeRequest,
  registeredRepositoryFor,
  snapshotFromGlabRow,
  type RegisteredRepositoryDeps,
} from '../registered-repositories.js';

const T0 = '2026-12-24T10:00:00.000Z';
const ref = (url: string): ParsedPullRequestRef => parsePullRequestRef(url)!;
const source = (forge: 'github' | 'gitlab', repository: string, repoPath?: string) =>
  ({ projectKey: 'web', repoKey: 'main', forge, repository, ...(repoPath ? { repoPath } : {}) }) as TicketWorkSource;

function setup(over: Partial<RegisteredRepositoryDeps> = {}) {
  return {
    buildSources: vi.fn(async () => [
      source('github', 'acme/broken'), source('github', 'Acme/Web', '/code/web'), source('gitlab', 'Acme/Team/API', '/code/api'),
    ]),
    gitLabTarget: vi.fn<RegisteredRepositoryDeps['gitLabTarget']>(async () => ({ host: 'git.acme.test', projectPath: 'Acme/Team/API' })),
    readMergeRequests: vi.fn<RegisteredRepositoryDeps['readMergeRequests']>(async () => [{ iid: 7, state: 'opened', title: 'Add it', source_branch: 'abc-2' }]),
    now: () => T0,
    ...over,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T0));
  _resetRegisteredRepositoriesForTests();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('registeredRepositoryFor', () => {
  it('finds a GitHub checkout whatever the case, and none for another host, another repository or a source without a checkout', async () => {
    const deps = setup();
    expect(await registeredRepositoryFor(ref('https://github.com/ACME/web/pull/1'), deps))
      .toEqual({ projectKey: 'web', forge: 'github', repository: 'Acme/Web', repoPath: '/code/web' });
    for (const url of ['https://ghe.acme.test/acme/web/pull/1', 'https://github.com/acme/other/pull/1', 'https://github.com/acme/broken/pull/1']) {
      expect(await registeredRepositoryFor(ref(url), deps)).toBeNull();
    }
  });

  it('says that the repository declares ci: none', async () => {
    const deps = setup({ buildSources: async () => [{ ...source('github', 'acme/web', '/code/web'), ciNone: true }] });
    expect(await registeredRepositoryFor(ref('https://github.com/acme/web/pull/1'), deps)).toMatchObject({ repoPath: '/code/web', ciNone: true });
  });

  it('compares the GitLab host when the checkout names one, else only the project', async () => {
    const here = ref('https://git.acme.test/acme/team/api/-/merge_requests/7');
    const elsewhere = ref('https://gitlab.com/acme/team/api/-/merge_requests/7');
    expect(await registeredRepositoryFor(here, setup())).toMatchObject({ repoPath: '/code/api' });
    expect(await registeredRepositoryFor(elsewhere, setup())).toBeNull();
    expect(await registeredRepositoryFor(elsewhere, setup({ gitLabTarget: async () => null }))).toMatchObject({ repoPath: '/code/api' });
  });

  it('builds the list once for ten lookups in 60 seconds, and again after that', async () => {
    const deps = setup();
    for (let i = 0; i < 10; i += 1) {
      await registeredRepositoryFor(ref('https://github.com/acme/web/pull/1'), deps);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(deps.buildSources).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await registeredRepositoryFor(ref('https://github.com/acme/web/pull/1'), deps);
    expect(deps.buildSources).toHaveBeenCalledTimes(2);
  });
});

describe('readRegisteredMergeRequest', () => {
  const listed = ref('https://git.acme.test/acme/team/api/-/merge_requests/7');

  it('answers the listed merge request, or why there is none', async () => {
    expect(await readRegisteredMergeRequest(listed, setup())).toMatchObject({ ok: true, snapshot: { state: 'open', title: 'Add it', headBranch: 'abc-2', syncedAt: T0 } });
    expect(await readRegisteredMergeRequest({ ...listed, number: 8 }, setup())).toEqual({ ok: false, reason: 'not-listed' });
    expect(await readRegisteredMergeRequest(listed, setup({ readMergeRequests: async () => null }))).toEqual({ ok: false, reason: 'unreadable' });
    const deps = setup();
    expect(await readRegisteredMergeRequest(ref('https://git.acme.test/acme/other/-/merge_requests/7'), deps)).toEqual({ ok: false, reason: 'not-registered' });
    expect(deps.readMergeRequests).not.toHaveBeenCalled();
  });
});

describe('snapshotFromGlabRow', () => {
  it.each<[string, GlabMrRow, object]>([
    ['open', { iid: 7, state: 'opened', approved: true, draft: true }, { state: 'open', reviewState: 'approved', isDraft: true }],
    ['merged', { iid: 7, state: 'merged' }, { state: 'merged' }],
    ['closed', { iid: 7, state: 'closed' }, { state: 'closed', reviewState: 'none' }],
    ['locked', { iid: 7, state: 'locked' }, { state: 'closed' }],
  ])('never says that the checks of a %s merge request pass', (_name, row, expected) => {
    expect(snapshotFromGlabRow(row, T0)).toMatchObject({ checks: 'pending', mergeable: null, author: null, ...expected });
  });
});
