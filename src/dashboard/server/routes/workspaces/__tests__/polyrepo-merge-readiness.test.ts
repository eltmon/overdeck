/**
 * PAN-5826: a polyrepo merge waits until every member can merge before it
 * merges any, and a failed run leaves no member armed to merge later.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setGitHubLocalState } from '../../../../../lib/github-state/local-state.js';
import { localStateFrom } from '../../../../../lib/github-state/local-view.js';
import type { AutoMergeCancel, MergeReadiness } from '../../../../../lib/forge.js';
import {
  awaitPolyrepoMergeReady,
  disarmPolyrepoMembers,
  POLYREPO_READY_POLL_MS,
  POLYREPO_READY_TIMEOUT_MS,
  type PolyrepoMember,
} from '../polyrepo-merge-readiness.js';

const members: PolyrepoMember[] = ['api', 'infra', 'docs'].map((repoKey) => ({
  repoKey,
  forge: 'gitlab',
  artifactId: '1',
  cwd: `/ws/${repoKey}`,
  head: `${repoKey}-head`,
}));

function adapters(
  readiness: (repoKey: string) => MergeReadiness | Promise<MergeReadiness>,
  cancel: (repoKey: string) => AutoMergeCancel | Promise<AutoMergeCancel> = () => 'not-armed',
) {
  const readMergeReadiness = vi.fn(async (input: { cwd?: string }) => readiness(input.cwd!.split('/').pop()!));
  const cancelAutoMerge = vi.fn(async (input: { cwd?: string }) => cancel(input.cwd!.split('/').pop()!));
  return { adapterFor: () => ({ readMergeReadiness, cancelAutoMerge }), readMergeReadiness, cancelAutoMerge };
}

describe('awaitPolyrepoMergeReady (PAN-5826)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes once every member can merge, reading each with its pinned head', async () => {
    const { adapterFor, readMergeReadiness } = adapters(() => ({ state: 'ready' }));

    await expect(awaitPolyrepoMergeReady(members, adapterFor)).resolves.toBeNull();
    expect(readMergeReadiness).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/ws/infra', matchHeadCommit: 'infra-head' }));
  });

  it('asks each forge for a pipeline that ran when the merge is automatic (PAN-6070 review)', async () => {
    const { adapterFor, readMergeReadiness } = adapters(() => ({ state: 'ready' }));
    await expect(awaitPolyrepoMergeReady(members.map(member => ({ ...member, requirePipelineRun: true })), adapterFor)).resolves.toBeNull();
    expect(readMergeReadiness).toHaveBeenCalledWith(expect.objectContaining({ requirePipelineRun: true }));
  });

  it('reads once and reports a pending member at once with timeoutMs 0 (PAN-6070 review)', async () => {
    const { adapterFor, readMergeReadiness } = adapters((repoKey) => (repoKey === 'infra' ? { state: 'pending', reason: 'pipeline is running' } : { state: 'ready' }));
    await expect(awaitPolyrepoMergeReady(members, adapterFor, { timeoutMs: 0 }))
      .resolves.toBe('Cannot merge: after one readiness check, infra pipeline is running; no repo was merged');
    expect(readMergeReadiness).toHaveBeenCalledTimes(members.length);
  });

  it('waits for a running pipeline and passes once it is green', async () => {
    let apiReads = 0;
    const { adapterFor } = adapters((repoKey) => (
      repoKey === 'api' && ++apiReads < 3 ? { state: 'pending', reason: 'pipeline is running' } : { state: 'ready' }
    ));

    const result = awaitPolyrepoMergeReady(members, adapterFor);
    await vi.advanceTimersByTimeAsync(POLYREPO_READY_POLL_MS * 2);
    await expect(result).resolves.toBeNull();
  });

  it('refuses, after the timeout, while a member pipeline still runs', async () => {
    const { adapterFor } = adapters((repoKey) => (
      repoKey === 'api' ? { state: 'pending', reason: 'pipeline is running' } : { state: 'ready' }
    ));

    const result = awaitPolyrepoMergeReady(members, adapterFor);
    await vi.advanceTimersByTimeAsync(POLYREPO_READY_TIMEOUT_MS + POLYREPO_READY_POLL_MS);
    await expect(result).resolves.toBe('Cannot merge: after 15 minutes, api pipeline is running; no repo was merged');
  });

  it('refuses at once when a member is blocked', async () => {
    const { adapterFor } = adapters((repoKey) => (
      repoKey === 'infra' ? { state: 'blocked', reason: 'pipeline failed' } : { state: 'pending', reason: 'pipeline is running' }
    ));

    await expect(awaitPolyrepoMergeReady(members, adapterFor)).resolves.toBe('Cannot merge: infra pipeline failed; no repo was merged');
  });

  it('keeps waiting through a failed read and names it at the timeout', async () => {
    const { adapterFor } = adapters((repoKey) => {
      if (repoKey === 'docs') throw new Error('glab timed out');
      return { state: 'ready' };
    });

    const result = awaitPolyrepoMergeReady(members, adapterFor);
    await vi.advanceTimersByTimeAsync(POLYREPO_READY_TIMEOUT_MS + POLYREPO_READY_POLL_MS);
    await expect(result).resolves.toContain('docs merge status could not be read (glab timed out)');
  });
});

describe('disarmPolyrepoMembers (PAN-5826)', () => {
  it('cancels auto-merge on the failed member and on members never attempted, never on a landed one', async () => {
    const { adapterFor, cancelAutoMerge } = adapters(() => ({ state: 'ready' }), (repoKey) => (repoKey === 'infra' ? 'cancelled' : 'not-armed'));

    const report = await disarmPolyrepoMembers(members, new Set(['api']), adapterFor);

    expect(cancelAutoMerge.mock.calls.map(([input]) => input.cwd)).toEqual(['/ws/infra', '/ws/docs']);
    expect(report).toBe('merged: api; not merged: infra, docs; auto-merge cancelled on: infra');
  });

  it('counts a member the forge reports merged as merged', async () => {
    const { adapterFor } = adapters(() => ({ state: 'ready' }), (repoKey) => (repoKey === 'api' ? 'merged' : 'not-armed'));

    await expect(disarmPolyrepoMembers(members, new Set(), adapterFor)).resolves.toBe('merged: api; not merged: infra, docs');
  });

  it('names a member whose state could not be read', async () => {
    const { adapterFor } = adapters(() => ({ state: 'ready' }), (repoKey) => {
      if (repoKey === 'docs') throw new Error('401 Unauthorized');
      return 'not-armed';
    });

    await expect(disarmPolyrepoMembers(members, new Set(), adapterFor)).resolves.toBe(
      'merged: none; not merged: api, infra; could not confirm merge state or cancel auto-merge on: docs (401 Unauthorized)',
    );
  });
});

describe('awaitPolyrepoMergeReady with the local GitHub state (PAN-7396)', () => {
  const onGitHub: PolyrepoMember = { repoKey: 'web', forge: 'github', artifactUrl: 'https://github.com/O/Web/pull/3', cwd: '/ws/web', head: 'web-head' };
  const onGitLab: PolyrepoMember = { repoKey: 'api', forge: 'gitlab', artifactUrl: 'https://gitlab.com/g/api/-/merge_requests/4', cwd: '/ws/api', head: 'api-head' };
  let withdraw = () => undefined as void;
  beforeEach(() => {
    vi.useFakeTimers();
    withdraw = setGitHubLocalState(localStateFrom(() => null, { refresh: async () => undefined, hold: () => () => undefined, onChange: () => () => undefined }));
  });
  afterEach(() => { withdraw(); vi.useRealTimers(); });
  const readsOf = (read: ReturnType<typeof adapters>['readMergeReadiness'], repoKey: string) => read.mock.calls.filter(([input]) => input.cwd === `/ws/${repoKey}`).length;

  it('polls GitLab, asks GitHub once a minute, and starts only when one reading has every member ready', async () => {
    let gitLabReady = false;
    let gitHub: MergeReadiness = { state: 'ready' };
    const { adapterFor, readMergeReadiness } = adapters((repoKey) => (repoKey === 'web' ? gitHub : gitLabReady ? { state: 'ready' } : { state: 'pending', reason: 'pipeline is running' }));
    const result = awaitPolyrepoMergeReady([onGitHub, onGitLab], adapterFor);
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 5_000);
    expect(readsOf(readMergeReadiness, 'api')).toBe(31);
    expect(readsOf(readMergeReadiness, 'web')).toBeLessThanOrEqual(6);
    // The GitHub member stopped being ready after its last read: the final reading finds it.
    gitHub = { state: 'blocked', reason: 'has conflicts' };
    gitLabReady = true;
    await vi.advanceTimersByTimeAsync(POLYREPO_READY_POLL_MS);
    await expect(result).resolves.toBe('Cannot merge: web has conflicts; no repo was merged');
  });

  it('asks about a pending GitHub member once a minute', async () => {
    const { adapterFor, readMergeReadiness } = adapters(() => ({ state: 'pending', reason: 'checks run' }));
    const result = awaitPolyrepoMergeReady([onGitHub], adapterFor);
    await vi.advanceTimersByTimeAsync(POLYREPO_READY_TIMEOUT_MS);
    await expect(result).resolves.toContain('after 15 minutes');
    expect(readsOf(readMergeReadiness, 'web')).toBeLessThanOrEqual(17);
  });
});
