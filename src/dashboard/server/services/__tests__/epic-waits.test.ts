import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EpicWaitUntil } from '@overdeck/contracts';

import type { StoredEpicItem, StoredSnapshot } from '../../../../lib/overdeck/epic-items.js';
import { createDeployProofs, describeWait, pullRequestPreview, ticketNamedBy, type DeployProof, type DeployProofDeps } from '../epic-waits.js';

const COMMIT = 'c'.repeat(40);
const TARGET = 'github.com/acme/web#9';

const snapshot = (state: StoredSnapshot['state'], over: Partial<StoredSnapshot> = {}): StoredSnapshot => ({
  state, isDraft: false, title: 'Add it', headBranch: 'abc-2', baseBranch: 'main', reviewState: 'none', checks: 'green', mergeable: null,
  additions: null, deletions: null, changedFiles: null, author: 'ada', updatedAt: null, mergedAt: null, closedAt: null, syncedAt: '', ...over,
});
const waitRow = (until: EpicWaitUntil, over: Partial<StoredEpicItem> = {}): StoredEpicItem => ({
  id: 4, epicKey: 'ABC-1', kind: 'wait', subject: 'gitlab.com/acme/api!7', target: TARGET, until, confirmedAt: null,
  createdAt: '2026-12-24T10:00:00.000Z', snapshot: snapshot('merged'), mergeCommit: COMMIT, ...over,
});
const describeRow = (row: StoredEpicItem, proof: DeployProof = 'checking') => {
  const { status, statusText, done } = describeWait(row, { peek: () => proof }, () => null);
  return [status, statusText, done];
};

function proofs(over: Partial<DeployProofDeps> = {}) {
  const environmentsOf = vi.fn<DeployProofDeps['environmentsOf']>(async () => [{ contained: true }, { contained: true }]);
  const deps = { environmentsOf, projectForRepository: vi.fn(() => ({ projectKey: 'web' })), ...over };
  return { ...createDeployProofs(deps), environmentsOf: deps.environmentsOf as typeof environmentsOf };
}
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-24T10:00:00.000Z'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('describeWait', () => {
  const confirmedAt = '2026-12-24T09:00:00.000Z';

  it.each<[string, Partial<StoredEpicItem>, unknown[], unknown[]]>([
    ['not read', { snapshot: null }, ['unknown', 'Not read yet', false], ['unknown', 'Not read yet', false]],
    ['open', { snapshot: snapshot('open') }, ['open', 'Still open', false], ['open', 'Still open', false]],
    ['closed', { snapshot: snapshot('closed') }, ['closed', 'Closed without merging', false], ['closed', 'Closed without merging', false]],
    ['merged', {}, ['merged', 'Merged', true], ['not-deployed', 'Merged, checking the deploy', false]],
  ])('%s, until merged and until deployed', (_name, over, untilMerged, untilDeployed) => {
    expect(describeRow(waitRow('merged', over))).toEqual(untilMerged);
    expect(describeRow(waitRow('deployed', over))).toEqual(untilDeployed);
    expect(describeRow(waitRow('deployed', { ...over, confirmedAt }))).toEqual(['deployed', 'Deployed, confirmed by you', true]);
  });

  it.each<[DeployProof, unknown[]]>([
    ['deployed', ['deployed', 'Deployed', true]],
    ['not-deployed', ['not-deployed', 'Merged, not deployed yet', false]],
    ['not-visible', ['deploy-not-visible', 'Merged, deploy not visible', false]],
  ])('a merged one whose deploy is %s', (proof, expected) => {
    expect(describeRow(waitRow('deployed'), proof)).toEqual(expected);
  });

  it('names both pull requests and the ticket of the one it waits for', () => {
    const ticketOf = vi.fn(() => 'ABC-2');
    expect(describeWait(waitRow('merged', { snapshot: snapshot('open', { stale: true }) }), { peek: () => 'checking' }, ticketOf)).toEqual({
      id: 4,
      waitingUrl: 'https://gitlab.com/acme/api/-/merge_requests/7',
      pullRequest: {
        url: 'https://github.com/acme/web/pull/9', repository: 'acme/web', number: 9, title: 'Add it', author: 'ada', state: 'open',
        isDraft: false, headRef: 'abc-2', stale: true,
      },
      ticket: 'ABC-2', until: 'merged', confirmedAt: null, status: 'open', statusText: 'Still open', done: false,
    });
    expect(ticketOf).toHaveBeenCalledWith(TARGET, expect.objectContaining({ state: 'open' }));
    expect(pullRequestPreview(TARGET, null)).toMatchObject({ state: 'unknown', title: null, stale: false });
  });
});

describe('ticketNamedBy', () => {
  const registered = (key: string) => ['ABC-12', 'WEB-3'].includes(key);

  it('takes the first registered key of the title, then of the branch', () => {
    expect(ticketNamedBy({ title: 'UTF-8 for abc-12 and WEB-3', headBranch: 'web-3' }, registered)).toBe('ABC-12');
    expect(ticketNamedBy({ title: 'Fix UTF-8', headBranch: 'feature/web-3-fix' }, registered)).toBe('WEB-3');
    expect(ticketNamedBy({ title: 'ABC-123', headBranch: null }, registered)).toBeNull();
    expect(ticketNamedBy(null, registered)).toBeNull();
  });
});

describe('createDeployProofs', () => {
  it('answers before the check ends, asks once in 60 seconds, and never again once every environment has it', async () => {
    let finish!: (value: Array<{ contained: boolean }>) => void;
    const { peek, environmentsOf } = proofs();
    environmentsOf.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));

    for (let i = 0; i < 5; i += 1) expect(peek(TARGET, COMMIT)).toBe('checking');
    finish([{ contained: true }, { contained: false }]);
    await settle();
    for (let i = 0; i < 5; i += 1) {
      expect(peek(TARGET, COMMIT)).toBe('not-deployed');
      await vi.advanceTimersByTimeAsync(11_000);
    }
    expect(environmentsOf).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(peek(TARGET, COMMIT)).toBe('not-deployed');
    await settle();
    expect(peek(TARGET, COMMIT)).toBe('deployed');
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(peek(TARGET, COMMIT)).toBe('deployed');
    expect(environmentsOf).toHaveBeenCalledTimes(2);
    expect(environmentsOf).toHaveBeenCalledWith('web', COMMIT);
  });

  it.each([
    ['one environment git could not tell', [{ contained: true }, { contained: null }], 'not-visible'],
    ['one behind, one unknown', [{ contained: null }, { contained: false }], 'not-deployed'],
    ['release checks disabled', [{ contained: null }], 'not-visible'],
    ['no environment', [], 'not-visible'],
  ])('%s', async (_name, environments, proof) => {
    const { peek } = proofs({ environmentsOf: async () => environments });
    peek(TARGET, COMMIT);
    await settle();
    expect(peek(TARGET, COMMIT)).toBe(proof);
  });

  it('sees no deploy off github.com, without a merge commit or without a project, and asks nothing', () => {
    const { peek, environmentsOf } = proofs();
    expect(peek('gitlab.com/acme/api!7', COMMIT)).toBe('not-visible');
    expect(peek('ghe.acme.test/acme/web#9', COMMIT)).toBe('not-visible');
    expect(peek(TARGET, null)).toBe('not-visible');
    expect(proofs({ projectForRepository: () => null }).peek(TARGET, COMMIT)).toBe('not-visible');
    expect(environmentsOf).not.toHaveBeenCalled();
  });

  it('keeps the last answer when a check is rejected, and tries again after 60 seconds', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { peek, environmentsOf } = proofs();
    environmentsOf.mockResolvedValueOnce([{ contained: false }]).mockRejectedValueOnce(new Error('git is gone'));
    peek(TARGET, COMMIT);
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    peek(TARGET, COMMIT);
    await settle();
    expect(peek(TARGET, COMMIT)).toBe('not-deployed');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(environmentsOf).toHaveBeenCalledTimes(2);
  });

  it('runs one check per project at a time', async () => {
    const running: string[] = [];
    const finish = new Map<string, () => void>();
    const { peek } = proofs({
      projectForRepository: (repository) => ({ projectKey: repository }),
      environmentsOf: (projectKey, commit) => new Promise((resolve) => {
        running.push(`${projectKey} ${commit[0]}`);
        finish.set(commit, () => resolve([{ contained: true }]));
      }),
    });
    const [a, b, c] = ['a', 'b', 'c'].map((letter) => letter.repeat(40));
    peek('github.com/acme/web#1', a!);
    peek('github.com/acme/web#2', b!);
    peek('github.com/acme/api#3', c!);
    expect(running).toEqual(['acme/web a', 'acme/api c']);
    finish.get(a!)!();
    await settle();
    expect(running).toEqual(['acme/web a', 'acme/api c', 'acme/web b']);
  });
});
