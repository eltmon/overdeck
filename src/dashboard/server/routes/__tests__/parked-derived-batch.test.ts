/**
 * PAN-3925: GET /api/parked derives each project's candidates in parallel,
 * and one project's failure drops only that project's rows.
 */
import { describe, expect, it, vi } from 'vitest';
import type { BackendPane, DerivedIssueState } from '@overdeck/contracts';

vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0];
    return prefix === 'PAN' ? { projectPath: '/repos/overdeck' }
      : prefix === 'MIN' ? { projectPath: '/repos/myn' }
      : null;
  },
}));

const { resolveDerivedParkedRows } = await import('../parked.js');

const state = (issueId: string, value: DerivedIssueState['state']) =>
  ({ issueId, state: value }) as DerivedIssueState;

describe('resolveDerivedParkedRows (PAN-3925)', () => {
  it('starts every project batch before any finishes', async () => {
    const started: string[] = [];
    const release: Array<() => void> = [];
    const loadStates = vi.fn((path: string, ids: readonly string[]) => {
      started.push(path);
      return new Promise<Map<string, DerivedIssueState>>((resolve) => {
        release.push(() => resolve(new Map(ids.map((id) => [id, state(id, 'parked')]))));
      });
    });

    const pending = resolveDerivedParkedRows({ now: () => 0, panes: [], issueIds: ['PAN-1', 'MIN-2'], loadStates });
    await vi.waitFor(() => expect(started.sort()).toEqual(['/repos/myn', '/repos/overdeck']));
    for (const done of release) done();

    const rows = await pending;
    expect(rows.map((row) => [row.issueId, row.orbit]).sort()).toEqual([
      ['MIN-2', 'operator-gate'],
      ['PAN-1', 'operator-gate'],
    ]);
  });

  it('keeps the other projects rows when one project batch fails', async () => {
    const loadStates = vi.fn(async (path: string, ids: readonly string[]) => {
      if (path === '/repos/myn') throw new Error('glab unreachable');
      return new Map(ids.map((id) => [id, state(id, 'parked')]));
    });

    const rows = await resolveDerivedParkedRows({ now: () => 0, panes: [], issueIds: ['PAN-1', 'MIN-2'], loadStates });

    expect(rows.map((row) => row.issueId)).toEqual(['PAN-1']);
  });
});

describe('resolveDerivedParkedRows — pane liveness (PAN-5013)', () => {
  const pane = (state: BackendPane['state']): BackendPane => ({
    id: `w1:${state}`,
    issue: 'PAN-1',
    role: 'work',
    harness: 'claude-code',
    model: 'unknown',
    state,
    stateSince: 0,
  });
  const loadStates = async (_path: string, ids: readonly string[]) =>
    new Map(ids.map((id) => [id, state(id, 'merged')]));

  it('a `done` pane on a merged issue is a live zombie session', async () => {
    const rows = await resolveDerivedParkedRows({ now: () => 0, panes: [pane('done')], issueIds: ['PAN-1'], loadStates });
    expect(rows.map((row) => [row.issueId, row.orbit])).toEqual([['PAN-1', 'zombie-session']]);
  });

  it('an `exited` pane on a merged issue is not live, so no zombie row', async () => {
    const rows = await resolveDerivedParkedRows({ now: () => 0, panes: [pane('exited')], issueIds: ['PAN-1'], loadStates });
    expect(rows).toEqual([]);
  });

  it('an `unknown` pane on a merged issue is live: unknown is not evidence of death', async () => {
    const rows = await resolveDerivedParkedRows({ now: () => 0, panes: [pane('unknown')], issueIds: ['PAN-1'], loadStates });
    expect(rows.map((row) => row.orbit)).toEqual(['zombie-session']);
  });

  it('the stuck row names the long-idle `done` pane, not a working one', async () => {
    const now = 3 * 60 * 60_000;
    const working = { ...pane('working'), stateSince: now };
    const done = { ...pane('done'), stateSince: now - 90 * 60_000 };
    const stuckStates = async (_path: string, ids: readonly string[]) =>
      new Map(ids.map((id) => [id, { issueId: id, state: 'working', attention: 'stuck' } as DerivedIssueState]));

    const rows = await resolveDerivedParkedRows({ now: () => now, panes: [working, done], issueIds: ['PAN-1'], loadStates: stuckStates });

    expect(rows).toHaveLength(1);
    expect(rows[0]?.orbit).toBe('idle-running');
    expect(rows[0]?.details).toMatchObject({ agentId: 'w1:done', idleMinutes: 90 });
  });

  it('the stuck row names the longest-idle pane when several are idle', async () => {
    const now = 3 * 60 * 60_000;
    const recent = { ...pane('idle'), id: 'w1:recent', stateSince: now - 5 * 60_000 };
    const oldest = { ...pane('done'), id: 'w1:oldest', stateSince: now - 120 * 60_000 };
    const stuckStates = async (_path: string, ids: readonly string[]) =>
      new Map(ids.map((id) => [id, { issueId: id, state: 'working', attention: 'stuck' } as DerivedIssueState]));

    const rows = await resolveDerivedParkedRows({ now: () => now, panes: [recent, oldest], issueIds: ['PAN-1'], loadStates: stuckStates });

    expect(rows[0]?.details).toMatchObject({ agentId: 'w1:oldest', idleMinutes: 120 });
  });
});
