import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDetailsPlan } from '../../../src/dashboard/server/services/current-details-plan.js';
import type { DetailsPlan } from '../../../src/dashboard/server/services/details-plan.js';
import {
  createProjectResourceRefreshQueue,
  membershipRefreshForProject,
  PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS,
  shouldRefreshMembershipForResourceRefresh,
} from '../../../src/dashboard/server/services/project-resource-refresh-queue.js';

import { asOwnWork, isDeliberate, withDeliberateLane } from '../../../src/lib/network/network-call.js';

const project = (name: string) => ({ name, path: `/${name}`, issue_prefix: name.toUpperCase() });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('a refresh that a person asked for (PAN-7680), and one of a project that opens (PAN-7681)', () => {
  it.each(['operator-refresh', 'project-opened'])('%s reads the membership at once, however young the snapshot is', (reason) => {
    expect(membershipRefreshForProject(project('alpha'), new Set([reason]), { ageMs: () => 0, fallbackMs: () => 60_000, trackerType: () => 'github' })).toBe(true);
  });
});

describe('a project that waits for its turn (PAN-7682)', () => {
  afterEach(() => setDetailsPlan(null));
  const reads = (...reasons: string[]) =>
    membershipRefreshForProject(project('alpha'), new Set(reasons), { ageMs: () => null, fallbackMs: () => 0, trackerType: () => 'github' });

  it('is not asked for its pipeline lists when its tickets arrive, but at its turn and when somebody opens it', () => {
    let waits = true;
    setDetailsPlan({ waitsForTurn: ({ path }: { path: string }) => waits && path === '/alpha' } as unknown as DetailsPlan);
    expect(reads('tracker:issues-changed')).toBe(false);
    for (const reason of ['project-opened', 'operator-refresh', 'boot-warm', 'details-due']) expect(reads('tracker:issues-changed', reason)).toBe(true);
    waits = false;
    expect(reads('tracker:issues-changed')).toBe(true);
  });
});

describe('project resource refresh queue', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('coalesces repeated projects and preserves first-seen FIFO order', async () => {
    const refreshProjects = vi.fn().mockResolvedValue(undefined);
    const queue = createProjectResourceRefreshQueue({ refreshProjects });
    const alpha = project('alpha');
    const beta = project('beta');

    queue.enqueueProject(alpha, 'agent.created');
    queue.enqueueProject(alpha, 'agent.started');
    queue.enqueueProject(beta, 'agent.created');

    await vi.advanceTimersByTimeAsync(PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS);
    await queue.whenIdle();

    expect(refreshProjects).toHaveBeenCalledOnce();
    expect(refreshProjects.mock.calls[0]?.[0]).toEqual([alpha, beta]);
    expect(refreshProjects.mock.calls[0]?.[1].reasonsByProjectPath).toEqual(new Map([
      [alpha.path, new Set(['agent.created', 'agent.started'])],
      [beta.path, new Set(['agent.created'])],
    ]));
    queue.stop();
  });

  it('gathers a project that is only there for the periodic refresh after the events (PAN-7678)', async () => {
    const refreshProjects = vi.fn().mockResolvedValue(undefined);
    const queue = createProjectResourceRefreshQueue({ refreshProjects });
    const periodic = project('periodic');
    const both = project('both');
    const event = project('event');

    queue.enqueueProject(periodic, 'periodic-convergence');
    queue.enqueueProject(periodic, 'details-due');
    queue.enqueueProject(both, 'periodic-convergence');
    queue.enqueueProject(event, 'agent.created');
    queue.enqueueProject(both, 'agent.started');
    expect(queue.hasPending('periodic-convergence')).toBe(true);

    await vi.advanceTimersByTimeAsync(PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS);
    await queue.whenIdle();

    expect(refreshProjects.mock.calls[0]?.[0]).toEqual([both, event, periodic]);
    expect(queue.hasPending('periodic-convergence')).toBe(false);
    queue.stop();
  });

  it('a turn by pace reads the membership however young it is (PAN-7681)', () => {
    const deps = { ageMs: () => 29 * 60_000, fallbackMs: () => 30 * 60_000, trackerType: () => 'github' as const };
    expect(membershipRefreshForProject(project('alpha'), new Set(['periodic-convergence']), deps)).toBe(false);
    expect(membershipRefreshForProject(project('alpha'), new Set(['periodic-convergence', 'details-due']), deps)).toBe(true);
  });

  it('re-gathers membership for close-out status changes but not agent-only refreshes', () => {
    const closeOutContext = {
      reasonsByProjectPath: new Map([['/alpha', new Set(['issue.statusChanged:closed-out'])]]),
    };
    const nonTerminalContext = {
      reasonsByProjectPath: new Map([['/alpha', new Set(['issue.statusChanged', 'agent.stopped'])]]),
    };

    expect(shouldRefreshMembershipForResourceRefresh(closeOutContext)).toBe(true);
    expect(shouldRefreshMembershipForResourceRefresh(nonTerminalContext)).toBe(false);
  });

  it.each(['opened', 'closed', 'reopened'])('re-gathers membership for pull_request:%s', (action) => {
    const context = {
      reasonsByProjectPath: new Map([['/alpha', new Set([`pull_request:${action}`])]]),
    };

    expect(shouldRefreshMembershipForResourceRefresh(context)).toBe(true);
  });

  describe('membershipRefreshForProject (PAN-5224)', () => {
    const alpha = project('alpha');

    it('healthy webhooks + GitHub tracker: periodic-convergence waits for the fallback interval (ac1)', () => {
      const deps = {
        ageMs: () => 10 * 60_000,
        fallbackMs: (trackerIsGithub: boolean) => (trackerIsGithub ? 30 * 60_000 : 5 * 60_000),
        trackerType: () => 'github' as const,
      };
      expect(membershipRefreshForProject(alpha, new Set(['periodic-convergence']), deps)).toBe(false);
      expect(membershipRefreshForProject(alpha, new Set(['periodic-convergence']), { ...deps, ageMs: () => 31 * 60_000 })).toBe(true);
      expect(membershipRefreshForProject(alpha, new Set(['periodic-convergence']), { ...deps, ageMs: () => null })).toBe(true);
    });

    it('a Linear-tracker project, or webhooks not healthy, refreshes at the short fallback (ac2)', () => {
      const linearDeps = {
        ageMs: () => 6 * 60_000,
        fallbackMs: (trackerIsGithub: boolean) => (trackerIsGithub ? 30 * 60_000 : 5 * 60_000),
        trackerType: () => 'linear' as const,
      };
      expect(membershipRefreshForProject(alpha, new Set(['periodic-convergence']), linearDeps)).toBe(true);

      const unhealthyDeps = {
        ageMs: () => 6 * 60_000,
        fallbackMs: () => 5 * 60_000,
        trackerType: () => 'github' as const,
      };
      expect(membershipRefreshForProject(alpha, new Set(['periodic-convergence']), unhealthyDeps)).toBe(true);
    });

    it('any non-periodic membership reason refreshes at once; agent.started alone does not (ac3)', () => {
      const deps = {
        ageMs: () => 0,
        fallbackMs: () => Number.POSITIVE_INFINITY,
        trackerType: () => 'github' as const,
      };
      expect(membershipRefreshForProject(alpha, new Set(['periodic-convergence', 'pull_request:opened']), deps)).toBe(true);
      expect(membershipRefreshForProject(alpha, new Set(['agent.started']), deps)).toBe(false);
    });
  });

  it('runs at most one follow-up when the active project changes again', async () => {
    const first = deferred();
    const refreshProjects = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce(undefined);
    const queue = createProjectResourceRefreshQueue({ refreshProjects });
    const alpha = project('alpha');

    queue.enqueueProject(alpha, 'agent.created');
    await vi.advanceTimersByTimeAsync(PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS);
    expect(refreshProjects).toHaveBeenCalledOnce();

    queue.enqueueProject(alpha, 'agent.started');
    queue.enqueueProject(alpha, 'agent.stopped');
    first.resolve();
    await queue.whenIdle();

    expect(refreshProjects).toHaveBeenCalledTimes(2);
    expect(refreshProjects.mock.calls[1]?.[0]).toEqual([alpha]);
    expect(refreshProjects.mock.calls[1]?.[1].reasonsByProjectPath.get(alpha.path)).toEqual(
      new Set(['agent.started', 'agent.stopped']),
    );
    queue.stop();
  });

  it('a project that a person opens while another is gathered goes next, and as asked for, and those before it do not (PAN-7682)', async () => {
    const first = deferred();
    const gathered: Array<[string, boolean]> = [];
    const refreshProjects = vi.fn(async (projects: Array<{ name: string }>) => {
      gathered.push([projects.map(({ name }) => name).join('+'), isDeliberate()]);
      if (gathered.length === 1) await first.promise;
    });
    const queue = createProjectResourceRefreshQueue({ refreshProjects: refreshProjects as never });
    asOwnWork(() => queue.enqueueProject(project('a'), 'boot-warm'));
    await vi.advanceTimersByTimeAsync(PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS);
    queue.enqueueProject(project('c'), 'agent.created');
    queue.enqueueProject(project('b'), 'boot-warm');
    withDeliberateLane(() => queue.enqueueProject(project('b'), 'project-opened'));
    first.resolve();
    await queue.whenIdle();
    expect(gathered).toEqual([['a', false], ['b', true], ['c', false]]);

    // The timer that a person armed does not make the others theirs, and the mark ends with the gather.
    gathered.length = 0;
    withDeliberateLane(() => queue.enqueueProject(project('b'), 'project-opened'));
    queue.enqueueProject(project('c'), 'agent.created');
    await vi.advanceTimersByTimeAsync(PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS);
    await queue.whenIdle();
    queue.enqueueProject(project('b'), 'agent.created');
    await vi.advanceTimersByTimeAsync(PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS);
    await queue.whenIdle();
    expect(gathered.slice(-3)).toEqual([['b', true], ['c', false], ['b', false]]);
    queue.stop();
  });

  it.each([['project-opened', true], ['operator-refresh', true], ['merge.completed', false], ['review-door', false], ['pull_request:closed', false]])(
    'of what a person sent, %s makes a gather that is asked for: %s (PAN-7755)', async (reason, isAsked) => {
      const gathered: boolean[] = [];
      const queue = createProjectResourceRefreshQueue({ refreshProjects: (async () => { gathered.push(isDeliberate()); }) as never });
      withDeliberateLane(() => queue.enqueueProject(project('a'), reason));
      await vi.advanceTimersByTimeAsync(PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS);
      await queue.whenIdle();
      expect(gathered).toEqual([isAsked]);
      queue.stop();
    });

  it('continues with queued work after a failed batch', async () => {
    const first = deferred();
    const refreshProjects = vi.fn()
      .mockImplementationOnce(async () => {
        await first.promise;
        throw new Error('tracker unavailable');
      })
      .mockResolvedValueOnce(undefined);
    const queue = createProjectResourceRefreshQueue({ refreshProjects });
    const alpha = project('alpha');
    const beta = project('beta');

    queue.enqueueProject(alpha, 'agent.created');
    await vi.advanceTimersByTimeAsync(PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS);
    queue.enqueueProject(beta, 'agent.created');
    first.resolve();
    await queue.whenIdle();

    expect(refreshProjects).toHaveBeenCalledTimes(2);
    expect(queue.getState()).toMatchObject({ running: false, pendingProjectPaths: [], lastError: null });
    queue.stop();
  });
});
