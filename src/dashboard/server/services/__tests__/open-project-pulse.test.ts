import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ refresh: vi.fn(), confirmedAt: {} as Record<string, number>, repositories: vi.fn() }));
vi.mock('../../../../lib/github-state/local-state.js', () => ({
  gitHubLocalState: () => ({
    refresh: h.refresh,
    openPullRequests: (name: string) => (h.confirmedAt[name] === undefined ? null : { value: [], confirmedAt: h.confirmedAt[name], restored: false }),
  }),
}));
vi.mock('../project-repositories.js', () => ({ projectRepositories: h.repositories }));

import { currentNetworkLane, isDeliberate, withDeliberateLane } from '../../../../lib/network/network-call.js';
import { _resetOpenProjectsForTests, noteOpenProjects } from '../open-projects.js';
import { startOpenProjectPulse } from '../open-project-pulse.js';

const NOW = Date.parse('2026-12-28T12:00:00Z');
let stop: () => void;
let seq = 0;
const open = async (projects: string[], used: string[] = []) => {
  // Every note of a page comes with a POST, which counts as a person's.
  withDeliberateLane(() => noteOpenProjects({ page: 'p', seq: seq += 1, projects, used }, Date.now()));
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  _resetOpenProjectsForTests();
  h.confirmedAt = {};
  h.refresh.mockReset().mockResolvedValue(undefined);
  h.repositories.mockReset().mockResolvedValue(new Map([['a', ['o/a', 'o/docs']], ['b', ['o/b']]]));
  stop = startOpenProjectPulse();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('startOpenProjectPulse (PAN-7683)', () => {
  it('asks about each repository of a project that opens, once, and not after the stop', async () => {
    await open(['a']);
    await open(['a']);
    expect(h.refresh.mock.calls).toEqual([[{ repository: 'o/a', changed: true }], [{ repository: 'o/docs', changed: true }]]);
    stop();
    await open(['b']);
    expect(h.refresh).toHaveBeenCalledTimes(2);
  });

  it('leaves out what GitHub answered in the last minute', async () => {
    h.confirmedAt = { 'o/a': NOW - 59_000, 'o/docs': NOW - 60_000 };
    await open(['a']);
    expect(h.refresh.mock.calls).toEqual([[{ repository: 'o/docs', changed: true }]]);
  });

  it('goes ahead for a person, and is no look of a person when a page names the project by itself', async () => {
    const seen: unknown[] = [];
    h.refresh.mockImplementation(async () => { seen.push([isDeliberate(), currentNetworkLane()]); });
    await open(['b']);
    await open([]);
    await open(['b'], ['b']);
    expect(seen).toEqual([[false, undefined], [true, 'foreground']]);
  });

  it('says once why it could not, and goes on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.repositories.mockRejectedValueOnce(new Error('projects.yaml'));
    await open(['a']);
    expect(warn).toHaveBeenCalledTimes(1);
    await open(['a', 'b']);
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });
});
