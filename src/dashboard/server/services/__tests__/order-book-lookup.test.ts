/**
 * PAN-7396: what an order book with 300 unknown issues costs, counted at the
 * `gh` door with the real issue service, batcher and `lookUpOrderIssues`.
 */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn(), openOne: vi.fn() }));

// Somebody who opens an issue gets it with its body, through the tracker.
vi.mock('../../../../lib/tracker/factory.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), createTracker: () => ({ getIssue: (id: string) => { mocks.openOne(id); return Effect.fail(new Error('no answer')); } }),
}));
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../../../lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/tracker-utils.js')>()),
  resolveTrackerType: () => 'github',
  // Two repositories, so a request has to hold issues of both.
  resolveGitHubIssue: (id: string) => ({ isGitHub: true, owner: 'o', repo: id.startsWith('AAA') ? 'a' : 'b', prefix: id.slice(0, 3), number: Number(id.slice(4)) }),
}));

// The shared service gets the same empty cache as the one below.
vi.mock('../cache-service.js', () => ({ CacheService: class { getBackoffMs = () => 0; getSuspensionMs = () => 0; getStale = () => null; } }));

import { readKnownPipelineMembership } from '../../../../lib/cloister/issue-state-index.js';
import { GitHubQuotaPausedError } from '../../../../lib/github-quota/pause-gate.js';
import { NetworkPausedError } from '../../../../lib/network/network-call.js';
import { setDeferred } from '../../../../lib/github-state/deferred.js';
import { setGitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { keepIssueChanges, noteIssueChanges } from '../../../../lib/issue-changes.js';
import { lookUpOrderIssues, type OrderIssueBackfillService } from '../../../../lib/orders/resolver.js';
import { readIssueStatesQuery } from '../../routes/issue-read.js';
import { IssueDataService } from '../issue-data-service.js';
import { getSharedIssueService, startSharedIssueService } from '../issue-service-singleton.js';
import { _resetIssueLookupsForTests, CHANGES_WAIT_MS, keepLookedUpIssues, missingIssueFailureKind, resolveMissingIssues, resolveMissingIssueTitles } from '../issue-title-fallback.js';

const ids = Array.from({ length: 300 }, (_, index) => `${index % 2 ? 'AAA' : 'BBB'}-${index + 1}`);
const START = Date.UTC(2026, 11, 25, 12, 0);

/** GitHub's answer to a batch query. A number over 9000 does not exist. */
function answer(query: string): string {
  const data: Record<string, Record<string, unknown>> = {};
  const errors: unknown[] = [];
  for (const [, repository, fields] of query.matchAll(/(r\d+): repository\([^)]*\) \{ ((?:i\d+: issue\(number: \d+\) \{ \.\.\.IssueRow \} ?)+)\}/g)) {
    data[repository!] = {};
    for (const [, alias, number] of fields!.matchAll(/(i\d+): issue\(number: (\d+)\)/g)) {
      const missing = Number(number) > 9000;
      if (missing) errors.push({ type: 'NOT_FOUND', path: [repository, alias] });
      data[repository!]![alias!] = missing ? null : {
        databaseId: Number(number), number: Number(number), title: `Issue ${number}`, state: 'CLOSED', stateReason: 'COMPLETED',
        url: `https://github.com/o/r/issues/${number}`, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
        author: { login: 'x' }, assignees: { nodes: [] }, labels: { nodes: [] },
      };
    }
  }
  const stdout = JSON.stringify({ data, ...(errors.length ? { errors } : {}) });
  if (errors.length) throw Object.assign(new Error('gh failed'), { code: 1, stdout, stderr: 'gh: Could not resolve to an Issue' });
  return stdout;
}

describe('order-book lookups (PAN-7396)', () => {
  let service: IssueDataService;
  let endPoll: () => void;
  let inFlight: number;
  let mostInFlight: number;

  const lookUp = (issueIds: readonly string[], lane?: 'foreground') => lookUpOrderIssues(issueIds, {
    timeoutMs: 800,
    ...(lane ? { lane } : {}),
    service: {
      isStarted: () => true,
      issueIds: () => new Set(),
      hasPolledOnce: () => service.hasPolledOnce(),
      backfillIssues: (wanted, options) => service.backfillIssues(wanted, options),
    } satisfies OrderIssueBackfillService,
  });
  const rows = () => service.getIssues({ cycle: 'all', includeCompleted: true });

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    _resetIssueLookupsForTests();
    inFlight = 0;
    mostInFlight = 0;
    mocks.runGh.mockReset().mockImplementation(async (args: string[]) => {
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      return new Promise<{ stdout: string }>((resolve, reject) => setTimeout(() => {
        inFlight -= 1;
        try { resolve({ stdout: answer(args.at(-1)!) }); } catch (error) { reject(error); }
      }, 100));
    });
    service = new IssueDataService({ getBackoffMs: () => 0, getSuspensionMs: () => 0, getStale: () => null } as never);
    withoutPolls(service);
    await service.start();
  });

  /** Its first poll ends with `endPoll`. */
  function withoutPolls(service: IssueDataService): void {
    const inner = service as unknown as Record<string, () => unknown>;
    vi.spyOn(inner, 'ensureShadowStateLoaded').mockResolvedValue(undefined);
    vi.spyOn(inner, 'schedulePlanningRefreshForIssues').mockReturnValue(undefined);
    vi.spyOn(inner, 'scheduleDerivedStateRefreshForIssues').mockReturnValue(undefined);
    const poll = new Promise<void>((resolve) => { endPoll = resolve; });
    vi.spyOn(inner, 'pollGitHub').mockReturnValue(poll);
    for (const name of ['pollLinear', 'pollRally', 'pollJira']) vi.spyOn(inner, name).mockResolvedValue(undefined);
  }

  afterEach(() => {
    service.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('asks nothing before the first poll is over, and does not make the reader wait for it', async () => {
    await lookUp(ids);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.runGh).not.toHaveBeenCalled();

    endPoll();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.runGh).toHaveBeenCalledTimes(3);
    expect(rows()).toHaveLength(300);
  });

  it('asks for 300 issues of two repositories in 3 requests, one after the other', async () => {
    endPoll();
    await vi.advanceTimersByTimeAsync(0);
    const readers = [lookUp(ids), lookUp(ids), lookUp(ids.slice(0, 150))];
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(readers);

    expect(mocks.runGh).toHaveBeenCalledTimes(3);
    expect(mostInFlight).toBe(1);
    expect(rows()[0]).toMatchObject({ canonicalStatus: 'done' });

    // Closed issues stay known.
    await vi.advanceTimersByTimeAsync(3_600_000);
    await lookUp(ids);
    expect(mocks.runGh).toHaveBeenCalledTimes(3);
  });

  it('answers the state of issues at once, and reads the unknown ones in one batch for the next question', async () => {
    endPoll();
    await vi.advanceTimersByTimeAsync(0);
    expect(new Set(service.issueStates(ids.slice(0, 80)).values())).toEqual(new Set(['unknown']));
    service.issueStates(ids.slice(0, 80));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.runGh).toHaveBeenCalledTimes(1);
    expect(new Set(service.issueStates(ids.slice(0, 80).map((id) => id.toLowerCase())).values())).toEqual(new Set(['closed']));
    await vi.advanceTimersByTimeAsync(3_600_000);
    service.issueStates(ids.slice(0, 80));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.runGh).toHaveBeenCalledTimes(1);
  });

  it('PAN-7462: the pipeline question about an issue that no poll holds asks no tracker', async () => {
    service.stop();
    service = getSharedIssueService();
    withoutPolls(service);
    await startSharedIssueService();
    endPoll();
    await vi.advanceTimersByTimeAsync(0);
    // Over the local address, and inside the dashboard.
    expect(readIssueStatesQuery('AAA-2', true)).toMatchObject({ status: 200, states: { 'AAA-2': 'unknown' } });
    await readKnownPipelineMembership('AAA-4');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.runGh).not.toHaveBeenCalled();

    // The plain question still has it read for the next time.
    readIssueStatesQuery('AAA-2');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.runGh).toHaveBeenCalledTimes(1);
  });

  describe('over a restart (PAN-7496)', () => {
    const entries = new Map<string, { value: unknown; at: number }>();
    const store = { get: (key: string) => (entries.get(key) as never) ?? null, set: (key: string, _: string, value: unknown) => { entries.set(key, { value: structuredClone(value), at: Date.now() }); } };
    let mark: string;
    let forget: () => void;
    /** The gather's answer for both repositories: these issues changed since the last one. */
    const changed = (issues: Array<{ number: number; state: 'open' | 'closed' }> = [], since = Date.now() - 60 * 60_000) => {
      for (const repository of ['o/a', 'o/b']) noteIssueChanges(repository, { readAt: Date.now(), since, issues, mark });
    };
    const restart = async () => {
      _resetIssueLookupsForTests();
      keepIssueChanges(store);
      mocks.runGh.mockClear();
      await vi.advanceTimersByTimeAsync(20 * 60_000);
    };

    beforeEach(async () => {
      entries.clear();
      mark = 'm1';
      keepLookedUpIssues(store);
      keepIssueChanges(store);
      forget = setGitHubLocalState({ issuesChangedAt: () => ({ value: mark, confirmedAt: 1, restored: false }), onChange: () => () => undefined } as unknown as GitHubLocalState);
      endPoll();
      await vi.advanceTimersByTimeAsync(0);
      changed();
      const first = lookUp(ids);
      await vi.advanceTimersByTimeAsync(1_000);
      await first;
      expect(mocks.runGh).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1_000);
      changed();
    });
    afterEach(() => { keepLookedUpIssues(null); keepIssueChanges(null); forget(); });
    const asked = () => mocks.runGh.mock.calls.flatMap(([args]) => [...(args as string[]).at(-1)!.matchAll(/issue\(number: (\d+)\)/g)].map(([, number]) => Number(number)));

    it('asks for none of 300 issues that did not change', async () => {
      await restart();
      void lookUp(ids);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mocks.runGh).not.toHaveBeenCalled();
    });

    it('waits until it is known what changed while it was down, and then asks for nothing (PAN-7648)', async () => {
      await restart();
      mark = 'm2';
      const answered = vi.fn();
      void resolveMissingIssues(ids, { rereadOpen: true }).then(answered);
      await vi.advanceTimersByTimeAsync(3_000);
      // Until then nothing is said, as before: an order must not start on what was saved.
      expect(answered).not.toHaveBeenCalled();
      changed();
      await vi.advanceTimersByTimeAsync(0);
      expect(answered.mock.calls[0]![0].size).toBe(300);
      expect(answered.mock.calls[0]![0].get(ids[0]!)).toMatchObject({ state: 'closed' });
      expect(mocks.runGh).not.toHaveBeenCalled();
    });

    it('asks after the wait for what changed, for all when nobody said what changed, and at once for a person (PAN-7648)', async () => {
      await restart();
      mark = 'm2';
      void lookUp(ids);
      await vi.advanceTimersByTimeAsync(3_000);
      changed([{ number: 7, state: 'closed' }]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(asked()).toEqual([7]);

      await restart();
      mark = 'm3';
      void lookUp(ids);
      await vi.advanceTimersByTimeAsync(CHANGES_WAIT_MS - 1);
      expect(mocks.runGh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_001);
      expect(mocks.runGh).toHaveBeenCalledTimes(3);
      // It waited once: the next question has its answer at once.
      const again = vi.fn();
      void resolveMissingIssues(ids).then(again);
      await vi.advanceTimersByTimeAsync(0);
      expect(again.mock.calls[0]![0].size).toBe(300);

      await restart();
      mark = 'm4';
      void lookUp(ids.slice(0, 2), 'foreground');
      await vi.advanceTimersByTimeAsync(200);
      expect(mocks.runGh).toHaveBeenCalledTimes(1);
    });

    it('answers from what was saved while the repositories wait for their turn, but a person asks (PAN-7683)', async () => {
      await restart();
      forget();
      forget = setGitHubLocalState({ issuesChangedAt: () => null, onChange: () => () => undefined } as unknown as GitHubLocalState);
      try {
        setDeferred(['o/a', 'o/b'], 24 * 60 * 60_000);
        const answered = vi.fn();
        void resolveMissingIssues(ids, { rereadOpen: true }).then(answered);
        await vi.advanceTimersByTimeAsync(0);
        expect(answered.mock.calls[0]![0].size).toBe(300);
        expect(mocks.runGh).not.toHaveBeenCalled();
        void lookUp(ids.slice(0, 2), 'foreground');
        await vi.advanceTimersByTimeAsync(200);
        expect(mocks.runGh).toHaveBeenCalledTimes(1);
      } finally {
        setDeferred([], 0);
      }
    });

    it('waits once after a start, also when GitHub answers nothing at all (PAN-7648)', async () => {
      await restart();
      mark = 'm2';
      mocks.runGh.mockRejectedValue(new Error('no answer'));
      const first = vi.fn();
      void resolveMissingIssues(ids, { rereadOpen: true }).then(first);
      await vi.advanceTimersByTimeAsync(3_000);
      // A second question in the same start waits for the same end.
      const second = vi.fn();
      void resolveMissingIssues(ids.slice(0, 2)).then(second);
      await vi.advanceTimersByTimeAsync(CHANGES_WAIT_MS - 3_000);
      expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 1]);
      expect(first.mock.calls[0]![0].size).toBe(0);
      const later = vi.fn();
      void resolveMissingIssues(ids).then(later);
      await vi.advanceTimersByTimeAsync(0);
      expect(later).toHaveBeenCalledOnce();
    });

    it('hears the pulse too: when it confirms that nothing changed, no list of changes has to come (PAN-7653)', async () => {
      await restart();
      forget();
      let confirmed = false;
      const heard = new Set<() => void>();
      forget = setGitHubLocalState({
        issuesChangedAt: () => (confirmed ? { value: mark, confirmedAt: 1, restored: false } : null),
        onChange: (listener: () => void) => { heard.add(listener); return () => { heard.delete(listener); }; },
      } as unknown as GitHubLocalState);
      const answered = vi.fn();
      void resolveMissingIssues(ids, { rereadOpen: true }).then(answered);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(answered).not.toHaveBeenCalled();
      confirmed = true;
      for (const listener of heard) listener();
      await vi.advanceTimersByTimeAsync(0);
      expect(answered.mock.calls[0]![0].size).toBe(300);
      expect(mocks.runGh).not.toHaveBeenCalled();
      expect(heard.size).toBe(0);
    });

    it('asks for the one that changed while it was down', async () => {
      await restart();
      changed([{ number: 7, state: 'closed' }]);
      void lookUp(ids);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(asked()).toEqual([7]);
    });

    it('shows the saved titles while the changes are not known, and reads only what changed or was never saved (PAN-7531)', async () => {
      const titlesOf = async (issueIds: readonly string[]) => {
        const titles = resolveMissingIssueTitles(issueIds);
        await vi.advanceTimersByTimeAsync(1_000);
        return titles;
      };
      await restart();
      mark = 'm2';
      const titles = await titlesOf(ids);
      expect(titles.size).toBe(300);
      expect(titles.get(ids[6]!)).toBe('Issue 7');
      expect(mocks.runGh).not.toHaveBeenCalled();

      // The state of the same issues is not taken from what was saved.
      void lookUp(ids);
      await vi.advanceTimersByTimeAsync(CHANGES_WAIT_MS + 1_000);
      expect(mocks.runGh).toHaveBeenCalledTimes(3);

      await restart();
      changed([{ number: 7, state: 'closed' }]);
      expect((await titlesOf([...ids, 'AAA-4001'])).size).toBe(301);
      expect(asked()).toEqual([7, 4001]);
    });

    it('reads one live for a person who opens it', async () => {
      await restart();
      void lookUp([ids[0]!], 'foreground');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mocks.openOne).toHaveBeenCalledWith(ids[0]);
    });
  });

  it('remembers for a day that an issue does not exist', async () => {
    endPoll();
    await vi.advanceTimersByTimeAsync(0);
    const first = lookUp(['AAA-9001', 'AAA-1']);
    await vi.advanceTimersByTimeAsync(200);
    await first;
    expect(rows().map((row) => row.identifier)).toEqual(['AAA-1']);
    expect(missingIssueFailureKind('AAA-9001')).toBe('not-found');

    await vi.advanceTimersByTimeAsync(23 * 3_600_000);
    await lookUp(['AAA-9001']);
    expect(mocks.runGh).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    const again = lookUp(['AAA-9001']);
    await vi.advanceTimersByTimeAsync(200);
    await again;
    expect(mocks.runGh).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the door is closed', () => new NetworkPausedError('api.github.com', 'offline', START + 600_000)],
    ['GitHub calls are paused', () => new GitHubQuotaPausedError({ pool: 'user', bucket: 'graphql', kind: 'primary', until: new Date(START + 600_000).toISOString() } as never)],
  ])('asks once and then waits when %s', async (_name, error) => {
    mocks.runGh.mockImplementation(async () => { throw error(); });
    endPoll();
    await vi.advanceTimersByTimeAsync(0);
    for (let minute = 0; minute < 9; minute += 1) {
      await lookUp(ids);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(mocks.runGh).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(0);
    // Unknown, and never "does not exist".
    expect(missingIssueFailureKind('AAA-2')).toBe('unavailable');
  });

  it('asks a silent GitHub ever more rarely, once per wait, and all again when it answers', async () => {
    const working = mocks.runGh.getMockImplementation()!;
    mocks.runGh.mockImplementation(async () => { throw Object.assign(new Error('Command failed: gh api'), { code: 1, stderr: 'error connecting to api.github.com' }); });
    endPoll();
    await vi.advanceTimersByTimeAsync(0);
    for (let second = 0; second < 3_600; second += 10) {
      await lookUp(ids);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(mocks.runGh.mock.calls.length).toBeLessThanOrEqual(20);

    mocks.runGh.mockReset().mockImplementation(working);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    const reader = lookUp(ids);
    await vi.advanceTimersByTimeAsync(800);
    await reader;
    expect(mocks.runGh).toHaveBeenCalledTimes(3);
    expect(rows()).toHaveLength(300);
  });

  it('asks for a person also while GitHub counts as silent', async () => {
    mocks.runGh.mockImplementation(async () => { throw new NetworkPausedError('api.github.com', 'low-data', START + 600_000); });
    endPoll();
    await vi.advanceTimersByTimeAsync(0);
    await lookUp(ids);
    await lookUp(['AAA-2', 'AAA-4'], 'foreground');
    expect(mocks.runGh).toHaveBeenCalledTimes(2);
  });

  it('stops waiting at the limit of the reader when GitHub is slow', async () => {
    mocks.runGh.mockImplementation(() => new Promise(() => {}));
    endPoll();
    await vi.advanceTimersByTimeAsync(0);
    let done = false;
    void lookUp(ids).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(800);
    expect(done).toBe(true);
  });
});
