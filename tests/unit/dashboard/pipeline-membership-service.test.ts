import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDetailsPlan } from '../../../src/dashboard/server/services/current-details-plan.js';
import type { DetailsPlan } from '../../../src/dashboard/server/services/details-plan.js';
import {
  createPipelineMembershipService,
  firstListsTryAt,
  setFirstListsListener,
  getLastGoodMembershipSnapshot,
  getPipelineMembershipForProjects,
  getPipelineMembershipResultsForProjects,
  getPipelineMembershipSnapshotsForProjects,
  getPipelineMembershipSnapshotsForResourceDiscovery,
  membershipSnapshotAgeMs,
  readPipelineMembershipSnapshotsForProjects,
  PIPELINE_MEMBERSHIP_TTL_MS,
  PIPELINE_MEMBERSHIP_SNAPSHOT_TTL_MS,
  refreshMembershipSnapshotsForProjects,
  summarizePipelineMembership,
} from '../../../src/dashboard/server/services/pipeline-membership.js';
import {
  PipelineMembershipUnavailableError,
  PIPELINE_PROJECT_CONCURRENCY,
} from '../../../src/lib/pipeline-membership-gather.js';
import { NOTHING_RESTS, setResting } from '../../../src/lib/projects/resting.js';
import { resetSecondTriesForTests } from '../../../src/lib/github-quota/second-try.js';
import { asAsked, NetworkPausedError } from '../../../src/lib/network/network-call.js';
import { shouldRefreshMembershipForResourceRefresh } from '../../../src/dashboard/server/services/project-resource-refresh-queue.js';

describe('pipeline membership service', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('projects the authoritative result onto the issue DTO contract', () => {
    expect(summarizePipelineMembership({
      issueId: 'PAN-1966',
      inPipeline: true,
      bucket: 'post_merge_limbo',
      reasons: ['merged but open'],
      labelDrift: 'stale_absent',
      lenses: { L1_openPr: false, L2_unmergedBranch: false, L3_issueOpen: true, L4_phaseLabel: null },
    })).toEqual({ available: true, inPipeline: true, bucket: 'post_merge_limbo', labelDrift: 'stale_absent' });
  });

  it('caches classified membership within the TTL and refreshes after expiry', async () => {
    const gather = vi.fn().mockResolvedValue([{
      issueId: 'PAN-1', issueOpen: true, hasOpenPr: true, hasMergedPr: false,
      hasConventionBranch: true, branchUnmerged: true, hasMergedBranchWork: false, phaseLabel: 'in-review', hasXbriefSpec: true, explicitlyReady: false,
    }]);
    const getMembership = createPipelineMembershipService({ gather, now: Date.now });
    const project = { name: 'overdeck', path: '/project', github_repo: 'eltmon/overdeck', issue_prefix: 'PAN' };

    const first = await getMembership(project);
    const second = await getMembership(project);
    expect(gather).toHaveBeenCalledTimes(1);
    expect(first).toEqual(second);
    expect(first[0]).toMatchObject({ issueId: 'PAN-1', inPipeline: true, bucket: 'in_flight', labelDrift: null });

    await vi.advanceTimersByTimeAsync(PIPELINE_MEMBERSHIP_TTL_MS + 1);
    await getMembership(project);
    expect(gather).toHaveBeenCalledTimes(2);
  });

  it('keeps a slow membership gather single-flight beyond the TTL', async () => {
    let resolve!: (signals: []) => void;
    const gather = vi.fn(() => new Promise<[]>((done) => { resolve = done; }));
    const getMembership = createPipelineMembershipService({ gather, now: Date.now });
    const project = { name: 'slow', path: '/slow', github_repo: 'owner/slow', issue_prefix: 'PAN' };

    const first = getMembership(project);
    await vi.advanceTimersByTimeAsync(PIPELINE_MEMBERSHIP_TTL_MS * 2);
    const second = getMembership(project);

    expect(gather).toHaveBeenCalledOnce();
    resolve([]);
    await expect(Promise.all([first, second])).resolves.toEqual([[], []]);
  });

  it('resolves non-GitHub projects through the capability-aware gatherer', async () => {
    const signals = [{
      issueId: 'MIN-1', issueOpen: true, hasOpenPr: false, hasMergedPr: false,
      hasConventionBranch: true, branchUnmerged: true, hasMergedBranchWork: false, phaseLabel: null,
      hasXbriefSpec: false, explicitlyReady: false,
    }];
    const gather = vi.fn().mockResolvedValue(signals);
    const getMembership = createPipelineMembershipService({ gather, now: Date.now });
    const project = {
      name: 'linear-project',
      path: '/linear-project',
      issue_prefix: 'MIN',
      gitlab_repo: 'owner/project',
    };

    await expect(getMembership(project)).resolves.toEqual([
      expect.objectContaining({ issueId: 'MIN-1', inPipeline: true }),
    ]);
    expect(gather).toHaveBeenCalledWith(project);
  });

  it('collects mixed-project membership for the issues route without rejecting non-GitHub projects', async () => {
    const projects = [
      { name: 'overdeck', path: '/overdeck', issue_prefix: 'PAN', github_repo: 'eltmon/overdeck' },
      { name: 'mind-your-now', path: '/myn', issue_prefix: 'MIN' },
    ];
    const getMembership = vi.fn().mockImplementation(async (project: { github_repo?: string }) =>
      project.github_repo ? [{ issueId: 'PAN-1966' }] : []);

    await expect(getPipelineMembershipForProjects(projects, getMembership)).resolves.toEqual([
      { issueId: 'PAN-1966' },
    ]);
    expect(getMembership).toHaveBeenCalledTimes(2);
  });

  it('isolates one project failure in explicit result metadata', async () => {
    const projects = [
      { name: 'healthy', path: '/healthy', github_repo: 'owner/healthy', issue_prefix: 'PAN' },
      { name: 'failed', path: '/failed', github_repo: 'owner/failed', issue_prefix: 'PAN' },
    ];
    const failure = new Error('GitHub unavailable');
    const getMembership = vi.fn().mockImplementation(async (project: { path: string }) => {
      if (project.path === '/failed') throw failure;
      return [{ issueId: 'PAN-1' }];
    });

    const results = await getPipelineMembershipResultsForProjects(projects, getMembership);

    expect(results[0]).toMatchObject({ project: projects[0], memberships: [{ issueId: 'PAN-1' }] });
    expect(results[1]).toMatchObject({ project: projects[1], error: failure });
  });

  it('keeps request-side snapshot reads free of tracker and git discovery', async () => {
    const project = { name: 'snapshot-read', path: '/snapshot-read', github_repo: 'owner/repo', issue_prefix: 'PAN' };
    const getMembership = Object.assign(vi.fn().mockResolvedValue([{ issueId: 'PAN-1' }]), { invalidate: vi.fn() });

    expect(readPipelineMembershipSnapshotsForProjects([project])[0]?.error).toBeInstanceOf(Error);
    expect(getMembership).not.toHaveBeenCalled();

    await refreshMembershipSnapshotsForProjects([project], getMembership);
    expect(readPipelineMembershipSnapshotsForProjects([project])[0]?.memberships).toEqual([{ issueId: 'PAN-1' }]);
    expect(getMembership).toHaveBeenCalledOnce();
  });

  it('PAN-2972: logs a cold-cache refresh failure and surfaces the cause on subsequent reads', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const project = { name: 'cold-failure', path: '/cold-failure', github_repo: 'owner/cold-failure', issue_prefix: 'PAN' };
      const getMembership = Object.assign(
        vi.fn().mockRejectedValue(new PipelineMembershipUnavailableError(
          'forge_unavailable',
          'Linear 503 connection termination',
        )),
        { invalidate: vi.fn() },
      );

      await refreshMembershipSnapshotsForProjects([project], getMembership);

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('refresh failed for cold-failure'),
        'Linear 503 connection termination',
      );
      const read = readPipelineMembershipSnapshotsForProjects([project])[0];
      expect(read?.error).toBeInstanceOf(Error);
      expect((read?.error as Error).message).toBe(
        'Pipeline membership refresh failed: Linear 503 connection termination',
      );
      expect(read?.unavailableReason).toBe('forge_unavailable');

      // A later successful refresh clears the recorded failure.
      getMembership.mockResolvedValue([{ issueId: 'PAN-1' }]);
      await refreshMembershipSnapshotsForProjects([project], getMembership);
      const recovered = readPipelineMembershipSnapshotsForProjects([project])[0];
      expect(recovered?.memberships).toEqual([{ issueId: 'PAN-1' }]);
      expect(recovered?.unavailableReason).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('PAN-3924: a failed refresh after a success keeps serving the last-good snapshot', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const project = { name: 'pan-3924-last-good', path: '/pan-3924-last-good', github_repo: 'owner/last-good', issue_prefix: 'PAN' };
      const getMembership = Object.assign(
        vi.fn().mockResolvedValue([{ issueId: 'PAN-9' }]),
        { invalidate: vi.fn() },
      );

      await refreshMembershipSnapshotsForProjects([project], getMembership);
      getMembership.mockRejectedValueOnce(new PipelineMembershipUnavailableError(
        'forge_unavailable',
        'gh api graphql failed (exit 1, attempt 2): error connecting',
      ));
      await refreshMembershipSnapshotsForProjects([project], getMembership);

      expect(getMembership).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('refresh failed for pan-3924-last-good; keeping last-good snapshot:'),
        expect.stringContaining('gh api graphql failed (exit 1, attempt 2): error connecting'),
      );
      const read = readPipelineMembershipSnapshotsForProjects([project])[0];
      expect(read?.memberships).toEqual([{ issueId: 'PAN-9' }]);
      expect(read?.error).toBeUndefined();
      expect(read?.unavailableReason).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('classifies untyped snapshot failures as gather_failed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const project = { name: 'plain-failure', path: '/plain-failure', github_repo: 'owner/plain-failure', issue_prefix: 'PAN' };
      const getMembership = Object.assign(
        vi.fn().mockRejectedValue(new Error('unexpected failure')),
        { invalidate: vi.fn() },
      );

      await refreshMembershipSnapshotsForProjects([project], getMembership);

      expect(readPipelineMembershipSnapshotsForProjects([project])[0]).toMatchObject({
        unavailableReason: 'gather_failed',
        error: expect.objectContaining({ message: expect.stringContaining('unexpected failure') }),
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('returns unavailable on a cold read, then serves the successful snapshot while refreshing', async () => {
    const project = { name: 'snapshot-test', path: '/snapshot-test', github_repo: 'owner/repo', issue_prefix: 'PAN' };
    const getMembership = vi.fn().mockResolvedValue([{ issueId: 'PAN-1' }]);

    expect(getPipelineMembershipSnapshotsForProjects([project], getMembership)[0]?.error).toBeInstanceOf(Error);
    await vi.runAllTimersAsync();
    await Promise.resolve();
    expect(getPipelineMembershipSnapshotsForProjects([project], getMembership)[0]?.memberships).toEqual([{ issueId: 'PAN-1' }]);

    await vi.advanceTimersByTimeAsync(PIPELINE_MEMBERSHIP_SNAPSHOT_TTL_MS + 1);
    expect(getPipelineMembershipSnapshotsForProjects([project], getMembership)[0]?.memberships).toEqual([{ issueId: 'PAN-1' }]);
  });

  it('does not recrawl membership on repeated 30-second resource refreshes', async () => {
    const project = { name: 'resources', path: '/resources', github_repo: 'owner/resources', issue_prefix: 'PAN' };
    const getMembership = vi.fn().mockResolvedValue([{ issueId: 'PAN-1' }]);

    await expect(getPipelineMembershipSnapshotsForResourceDiscovery([project], getMembership))
      .resolves.toEqual([{ project, memberships: [{ issueId: 'PAN-1' }] }]);
    await vi.advanceTimersByTimeAsync(30_001);
    await getPipelineMembershipSnapshotsForResourceDiscovery([project], getMembership);
    await vi.advanceTimersByTimeAsync(30_001);
    await getPipelineMembershipSnapshotsForResourceDiscovery([project], getMembership);

    expect(getMembership).toHaveBeenCalledOnce();
  });

  it('PAN-3647: a close-out status event refreshes post-merge limbo to clean terminal immediately', async () => {
    const project = { name: 'close-out', path: '/close-out', github_repo: 'owner/close-out', issue_prefix: 'PAN' };
    const signals = {
      issueId: 'PAN-3417',
      issueOpen: true,
      hasOpenPr: false,
      hasMergedPr: true,
      hasConventionBranch: true,
      branchUnmerged: false,
      hasMergedBranchWork: true,
      phaseLabel: 'verifying-on-main' as string | null,
      hasXbriefSpec: true,
      explicitlyReady: false,
    };
    const gather = vi.fn(async () => [{ ...signals }]);
    const getMembership = createPipelineMembershipService({ gather, now: Date.now });

    await refreshMembershipSnapshotsForProjects([project], getMembership);
    expect(readPipelineMembershipSnapshotsForProjects([project])[0]?.memberships?.[0]?.bucket)
      .toBe('post_merge_limbo');

    signals.issueOpen = false;
    signals.phaseLabel = null;
    const context = {
      reasonsByProjectPath: new Map([[project.path, new Set(['issue.statusChanged:closed-out'])]]),
    };
    expect(shouldRefreshMembershipForResourceRefresh(context)).toBe(true);
    await refreshMembershipSnapshotsForProjects([project], getMembership);

    expect(readPipelineMembershipSnapshotsForProjects([project])[0]?.memberships?.[0]).toMatchObject({
      issueId: 'PAN-3417',
      bucket: 'clean_terminal',
      inPipeline: false,
    });
    expect(gather).toHaveBeenCalledTimes(2);
  });

  it('PAN-2893: invalidate() drops the settled TTL entry so the next call re-gathers immediately', async () => {
    const gather = vi.fn().mockResolvedValue([]);
    const getMembership = createPipelineMembershipService({ gather, now: Date.now });
    const project = { name: 'inval', path: '/inval', github_repo: 'owner/inval', issue_prefix: 'PAN' };

    await getMembership(project);
    await getMembership(project);
    expect(gather).toHaveBeenCalledTimes(1);

    getMembership.invalidate(project.path);
    await getMembership(project);
    expect(gather).toHaveBeenCalledTimes(2);
  });

  it('PAN-2893: refreshMembershipSnapshotsForProjects re-gathers now, bypassing both TTLs', async () => {
    const project = { name: 'event-refresh', path: '/event-refresh', github_repo: 'owner/event-refresh', issue_prefix: 'PAN' };
    const gather = vi.fn().mockResolvedValue([]);
    const getMembership = createPipelineMembershipService({ gather, now: Date.now });

    await getPipelineMembershipSnapshotsForResourceDiscovery([project], getMembership);
    expect(gather).toHaveBeenCalledTimes(1);

    // Well inside both TTLs — a plain snapshot read must NOT re-gather…
    await getPipelineMembershipSnapshotsForResourceDiscovery([project], getMembership);
    expect(gather).toHaveBeenCalledTimes(1);

    // …but the event-driven refresh must.
    await refreshMembershipSnapshotsForProjects([project], getMembership);
    expect(gather).toHaveBeenCalledTimes(2);
  });

  it('PAN-2893: getLastGoodMembershipSnapshot serves the previous success and null when cold', async () => {
    expect(getLastGoodMembershipSnapshot('/never-gathered')).toBeNull();

    const project = { name: 'last-good', path: '/last-good', github_repo: 'owner/last-good', issue_prefix: 'PAN' };
    const memberships = [{ issueId: 'PAN-9' }];
    const getMembership = Object.assign(vi.fn().mockResolvedValue(memberships), { invalidate: vi.fn() });

    await refreshMembershipSnapshotsForProjects([project], getMembership);
    expect(getLastGoodMembershipSnapshot(project.path)).toEqual(memberships);

    // A later failing refresh keeps the last good value.
    getMembership.mockRejectedValueOnce(new Error('Linear 503'));
    await refreshMembershipSnapshotsForProjects([project], getMembership);
    expect(getLastGoodMembershipSnapshot(project.path)).toEqual(memberships);
  });

  it('PAN-5224 (review A6): membershipSnapshotAgeMs is null when cold, else now minus the last successful refresh', async () => {
    expect(membershipSnapshotAgeMs('/never-gathered')).toBeNull();

    const project = { name: 'age-check', path: '/age-check', github_repo: 'owner/age-check', issue_prefix: 'PAN' };
    const getMembership = Object.assign(vi.fn().mockResolvedValue([]), { invalidate: vi.fn() });

    let now = 1_000_000;
    await refreshMembershipSnapshotsForProjects([project], getMembership, () => now);

    expect(membershipSnapshotAgeMs(project.path, now)).toBe(0);
    now += 90_000;
    expect(membershipSnapshotAgeMs(project.path, now)).toBe(90_000);
  });

  it.each([
    ['issue snapshots', (projects, getMembership) => {
      getPipelineMembershipSnapshotsForProjects(projects, getMembership);
      return Promise.resolve();
    }],
    ['resource snapshots', (projects, getMembership) =>
      getPipelineMembershipSnapshotsForResourceDiscovery(projects, getMembership).then(() => undefined)],
  ] as const)('bounds concurrent multi-project refreshes for %s', async (_name, refresh) => {
    const projects = Array.from({ length: 7 }, (_, index) => ({
      name: `bounded-${_name}-${index}`,
      path: `/bounded-${_name}-${index}`,
      github_repo: `owner/repo-${index}`,
      issue_prefix: 'PAN',
    }));
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const getMembership = vi.fn(() => new Promise<[]>(resolve => {
      active++;
      maxActive = Math.max(maxActive, active);
      releases.push(() => { active--; resolve([]); });
    }));

    const result = refresh(projects, getMembership);
    await vi.waitFor(() => expect(getMembership).toHaveBeenCalledTimes(PIPELINE_PROJECT_CONCURRENCY));
    while (getMembership.mock.calls.length < projects.length) {
      releases.shift()!();
      await vi.waitFor(() => expect(getMembership.mock.calls.length).toBeGreaterThan(active));
    }
    while (releases.length > 0) releases.shift()!();
    await result;

    expect(maxActive).toBe(PIPELINE_PROJECT_CONCURRENCY);
  });
});

describe('refused by the limit for looks (PAN-7668)', () => {
  const gitHub = (path: string) => ({ name: path, path, github_repo: `o${path}`, issue_prefix: 'PAN' });
  const refusal = () => new PipelineMembershipUnavailableError('forge_transient', 'not asked', { cause: new NetworkPausedError('api.github.com', 'budget', Date.now() + 40_000) });
  const service = (gather: () => Promise<[]>) => createPipelineMembershipService({ gather, now: Date.now });
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
  afterEach(() => { resetSecondTriesForTests(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('no read of the page asks before the named time, and then all refused projects are asked about', async () => {
    const projects = [gitHub('/refused-a'), gitHub('/refused-b')];
    let refusals = 2;
    const gather = vi.fn(async (): Promise<[]> => { if (refusals > 0) { refusals -= 1; throw refusal(); } return []; });
    // A page that opens cold is not held until then.
    expect((await getPipelineMembershipSnapshotsForResourceDiscovery(projects, service(gather))).every(({ error }) => error)).toBe(true);
    for (let read = 0; read < 13; read += 1) { getPipelineMembershipSnapshotsForProjects(projects, service(gather)); await vi.advanceTimersByTimeAsync(3_000); }
    expect(gather).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(gather).toHaveBeenCalledTimes(4);
    expect(readPipelineMembershipSnapshotsForProjects(projects).every(({ memberships }) => memberships !== undefined)).toBe(true);
  });

  it('a project without any lists is asked about at each named time until they are there, says when, and is reported once (PAN-7499)', async () => {
    const [project] = [gitHub('/refused-e')];
    const arrived = vi.fn();
    setFirstListsListener(arrived);
    let refusals = 3;
    const gather = vi.fn(async (): Promise<[]> => { if (refusals > 0) { refusals -= 1; throw refusal(); } return []; });
    const from = Date.now();
    getPipelineMembershipSnapshotsForProjects([project], service(gather));
    await vi.advanceTimersByTimeAsync(1);
    // It is asked again at the very time that it says.
    const saidAt = firstListsTryAt(project.path)!;
    expect(saidAt - from).toBeGreaterThanOrEqual(40_000);
    await vi.advanceTimersByTimeAsync(saidAt - Date.now() - 1);
    expect(gather).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(gather).toHaveBeenCalledTimes(2);
    expect(arrived).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * 45_000);
    expect(gather).toHaveBeenCalledTimes(4);
    expect(firstListsTryAt(project.path)).toBeNull();
    await refreshMembershipSnapshotsForProjects([project], service(gather));
    expect(arrived.mock.calls).toEqual([[project.path]]);
    setFirstListsListener(null);
  });

  it('a project that was put to sleep meanwhile is not asked about again, and names no time (PAN-7684)', async () => {
    const [sleeping, awake] = [gitHub('/refused-g'), gitHub('/refused-h')];
    const gather = vi.fn(async (_project: unknown): Promise<[]> => []).mockRejectedValueOnce(refusal()).mockRejectedValueOnce(refusal());
    getPipelineMembershipSnapshotsForProjects([sleeping, awake], service(gather as never));
    await vi.advanceTimersByTimeAsync(1);
    setResting({ projects: ['g'], repositories: [sleeping.github_repo], linear: false }, 10 * 60_000);
    try {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(gather.mock.calls.map(([project]) => (project as { path: string }).path)).toEqual([sleeping.path, awake.path, awake.path]);
      expect(firstListsTryAt(sleeping.path)).toBeNull();
    } finally {
      setResting(NOTHING_RESTS, 0);
    }
  });

  it('of the refused projects the one on a page is asked about first (PAN-7682)', async () => {
    const projects = [gitHub('/refused-i'), gitHub('/refused-j'), gitHub('/refused-k')];
    const gather = vi.fn(async (_project: unknown): Promise<[]> => []);
    for (const _ of projects) gather.mockRejectedValueOnce(refusal());
    getPipelineMembershipSnapshotsForProjects(projects, service(gather as never));
    await vi.advanceTimersByTimeAsync(1);
    setDetailsPlan({ rankOfProject: ({ path }: { path: string }) => (path === '/refused-k' ? 'open' : 'rest') } as unknown as DetailsPlan);
    try {
      await vi.advanceTimersByTimeAsync(46_000);
      expect(gather.mock.calls.slice(3).map(([project]) => (project as { path: string }).path)).toEqual(['/refused-k', '/refused-i', '/refused-j']);
    } finally {
      setDetailsPlan(null);
    }
  });

  it('an error that is no refusal names no time, also after a refusal', async () => {
    const [project] = [gitHub('/refused-f')];
    const gather = vi.fn(async (): Promise<[]> => { throw new Error('HTTP 502'); }).mockRejectedValueOnce(refusal());
    getPipelineMembershipSnapshotsForProjects([project], service(gather));
    await vi.advanceTimersByTimeAsync(1);
    expect(firstListsTryAt(project.path)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(46_000);
    expect(gather).toHaveBeenCalledTimes(2);
    expect(firstListsTryAt(project.path)).toBeNull();
  });

  it('with lists it is refused twice and then waits for the next read after the second named time', async () => {
    const projects = [gitHub('/refused-c')];
    const gather = vi.fn(async (): Promise<[]> => { throw refusal(); });
    await refreshMembershipSnapshotsForProjects(projects, service(async () => []));
    await vi.advanceTimersByTimeAsync(PIPELINE_MEMBERSHIP_SNAPSHOT_TTL_MS);
    getPipelineMembershipSnapshotsForProjects(projects, service(gather));
    await vi.advanceTimersByTimeAsync(46_000);
    expect(gather).toHaveBeenCalledTimes(2);
    getPipelineMembershipSnapshotsForProjects(projects, service(gather));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(gather).toHaveBeenCalledTimes(2);
    getPipelineMembershipSnapshotsForProjects(projects, service(gather));
    expect(gather).toHaveBeenCalledTimes(3);
  });

  it('the page of a person, and an event, do not wait for it', async () => {
    const projects = [gitHub('/refused-d')];
    const gather = vi.fn(async (): Promise<[]> => []).mockRejectedValueOnce(refusal());
    getPipelineMembershipSnapshotsForProjects(projects, service(gather));
    await vi.advanceTimersByTimeAsync(1);
    await asAsked(() => getPipelineMembershipSnapshotsForResourceDiscovery(projects, service(gather)));
    expect(gather).toHaveBeenCalledTimes(2);
    gather.mockRejectedValueOnce(refusal());
    await refreshMembershipSnapshotsForProjects(projects, service(gather));
    await refreshMembershipSnapshotsForProjects(projects, service(gather));
    expect(gather).toHaveBeenCalledTimes(4);
  });
});
