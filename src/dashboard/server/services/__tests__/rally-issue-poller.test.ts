import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ projects: vi.fn(), asked: [] as Array<string | undefined>, broken: new Set<string | undefined>(), refs: null as string[] | null }));
vi.mock('../../../../lib/tracker/tracker-projects.js', () => ({ findProjectsByRallyProject: mocks.projects }));
vi.mock('../../../../lib/tracker/rally.js', () => ({
  RallyTracker: class {
    constructor(private readonly config: { project?: string }) {}
    listIssues = () => Effect.tryPromise({
      try: async () => {
        mocks.asked.push(this.config.project);
        if (mocks.broken.has(this.config.project)) throw new Error('no such project');
        if (mocks.refs) return mocks.refs.map((ref) => ({ id: ref, ref, title: 'A story', state: 'open' }));
        return [{ id: `id-${this.config.project}`, ref: `US-${this.config.project}`, title: 'A story', state: 'open' }];
      },
      catch: (error) => error as Error,
    });
  },
}));

import { withDeliberateLane } from '../../../../lib/network/network-call.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';
import { fetchRallyDashboardIssues } from '../rally-issue-poller.js';
import { seedSharedPrefix } from '../../../../../tests/helpers/shared-prefix.js';

const config = { apiKey: ['fake', 'rally', 'key'].join('-'), project: 'global' } as Parameters<typeof fetchRallyDashboardIssues>[0];
const known = ['a', 'b'].map((key) => ({ identifier: `US-old-${key}`, project: { id: `rally-${key}` } }));
const ids = (rows: ReadonlyArray<{ identifier: string }>) => rows.map((row) => row.identifier);

beforeEach(() => {
  mocks.asked.length = 0;
  mocks.broken.clear();
  mocks.projects.mockReturnValue(['a', 'b'].map((key) => ({ key, config: { name: key.toUpperCase(), path: `/${key}`, rally_project: `oid-${key}` } })));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  setResting(NOTHING_RESTS, 0);
  vi.restoreAllMocks();
});

describe('fetchRallyDashboardIssues', () => {
  it('reads each project under its own name', async () => {
    const { rows, failures } = await fetchRallyDashboardIssues(config);
    expect(ids(rows)).toEqual(['US-oid-a', 'US-oid-b']);
    expect(rows[0]).toMatchObject({ project: { id: 'rally-a', name: 'A', color: '#00C7B1', icon: 'rally' } });
    expect(failures).toEqual([]);
  });

  it('keeps the known rows of a project that fails', async () => {
    mocks.broken.add('oid-a');
    const { rows, failures } = await fetchRallyDashboardIssues(config, known);
    expect(ids(rows)).toEqual(['US-old-a', 'US-oid-b']);
    expect(failures).toHaveLength(1);
  });

  it('without a project of its own reads the one RALLY_PROJECT, and rejects when that fails', async () => {
    mocks.projects.mockReturnValue([]);
    expect((await fetchRallyDashboardIssues(config)).rows[0]).toMatchObject({ identifier: 'US-global', project: { id: 'rally-project', name: 'Rally' } });
    mocks.broken.add('global');
    await expect(fetchRallyDashboardIssues(config)).rejects.toThrow('no such project');
  });

  it('does not ask for a project that rests, which keeps its rows, until a person wants to know (PAN-7684)', async () => {
    setResting({ projects: ['a'], repositories: [], linear: false }, 24 * 60 * 60_000);
    const { rows, failures, leftOut } = await fetchRallyDashboardIssues(config, known);
    expect([ids(rows), failures, leftOut, mocks.asked]).toEqual([['US-old-a', 'US-oid-b'], [], ['a'], ['oid-b']]);
    expect(ids((await withDeliberateLane(() => fetchRallyDashboardIssues(config, known))).rows)).toEqual(['US-oid-a', 'US-oid-b']);
  });

  it('reads one Rally project once for the projects that share it, under the home of each ticket (PAN-7807)', async () => {
    const shared = { tracker: 'rally' as const, rally_project: 'oid-a', issue_prefixes: ['US'] };
    const cleanup = seedSharedPrefix({ a: shared, b: shared }, { 'US-1': 'b' });
    try {
      mocks.projects.mockReturnValue(['a', 'b'].map((key) => ({ key, config: { name: key, path: `/${key}`, ...shared } })));
      mocks.refs = ['US-1', 'US-2'];
      const { rows } = await fetchRallyDashboardIssues(config);
      expect(mocks.asked).toEqual(['oid-a']);
      expect(rows.map((row) => [row.identifier, row.project.id, row.project.name])).toEqual([['US-1', 'rally-b', 'b'], ['US-2', 'rally-US', 'US']]);
    } finally {
      mocks.refs = null;
      cleanup();
    }
  });
});
