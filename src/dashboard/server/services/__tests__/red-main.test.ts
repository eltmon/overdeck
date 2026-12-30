import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/activity-logger.js', () => ({ clearStaleActivity: vi.fn(), emitActivityEntryOncePortable: vi.fn() }));
vi.mock('../../../../lib/boot-gates.js', () => ({ isPeerDashboardProcess: () => peer.on }));
vi.mock('../../../../lib/shutdown/drain-record.js', () => ({ isShutdownDrainingSync: () => false }));
vi.mock('../../../../lib/cloister/feedback-commit-author.js', () => ({ findCommitAuthorConversation: vi.fn() }));
vi.mock('../../../../lib/overdeck/control-settings.js', () => ({ isFlywheelRequireUatBeforeMerge: () => false }));
vi.mock('../../../../lib/projects.js', () => ({ getIssuePrefix: () => 'PAN', getProjectSync: vi.fn(), listProjectsSync: () => [], loadProjectsConfigSync: () => ({ projects: {} }), resolveProjectFromIssueSync: vi.fn() }));
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh: vi.fn() }));
const peer = vi.hoisted(() => ({ on: false }));

import { setGitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { runGh } from '../../../../lib/github-quota/run-gh.js';
import { NetworkPausedError } from '../../../../lib/network/network-call.js';
import { getProjectSync } from '../../../../lib/projects.js';
import { _resetRedMainRepairsForTests, isRedMainRepair, redMainRepairsKnown } from '../../../../lib/ci/red-main-repairs.js';
import type { MainCiState, MainMerge, MainRepair, MainRun, RedMain } from '../../../../lib/ci/red-main.js';
import { withGitHubEvent } from '../../../../lib/github-quota/event.js';
import { heldRedCi, keepWatchedCi } from '../red-main-watch.js';
import { _resetRedMainForTests, flakyIssueBody, quietRedMain, recordFlakyTest, redMainHold, redMainProjectHold, runRedMainTick, type RedMainTickDeps } from '../red-main.js';

const project = { key: 'overdeck', path: '/repos/r', repo: 'o/r', ticketsRepo: 'o/r', branch: 'main', role: 'act' as const, filesIssues: true };
const red: RedMain = { kind: 'red', sha: '9a780ad2f1234567', runId: 77, url: 'https://github.com/o/r/actions/runs/77', attempt: 1, again: false, runAttempt: 1, newerRun: false, rechecking: false, lastGreenSha: 'aaa', first: { sha: '9a780ad2f1234567', url: 'https://github.com/o/r/actions/runs/77', since: '2026-12-24T04:00:00Z' }, quiet: false };
const test = { job: 'test-e2e-shard (1/4)', file: 'tests/pan-7160-upload.spec.ts', name: 'Home: a failed upload' };
const merges: MainMerge[] = [
  { number: 7205, title: 'PAN-7160: upload', sha: '1', nearness: 1, conversations: ['conv-a'] },
  { number: 7196, title: 'PAN-7178: other', sha: '2', nearness: 0, conversations: ['conv-b'] },
];
const recoveredRun = { id: 77, head_sha: 'x', status: 'completed', conclusion: 'success', run_attempt: 2, html_url: 'u', updated_at: '2026-12-24T05:00:00Z' } as MainRun;

function deps(state: MainCiState, overrides: Partial<RedMainTickDeps> = {}) {
  const said = new Set<string>();
  return {
    projects: () => [project], state: async () => state,
    repairs: vi.fn(async (): Promise<MainRepair[]> => []), failedTests: vi.fn(async () => [test]), merges: vi.fn(async () => merges),
    announce: vi.fn(async (id: string): Promise<'new' | 'known' | 'failed'> => (said.has(id) ? 'known' : said.add(id) && 'new')),
    repeat: vi.fn(async () => true), clear: vi.fn(async (_id: string) => true), tell: vi.fn(async () => true), rerunFailedJobs: vi.fn(async () => undefined), recordFlaky: vi.fn(async (): Promise<'written' | 'limit'> => 'written'),
    now: () => Date.parse('2026-12-24T06:00:00Z'), ...overrides,
  } satisfies RedMainTickDeps;
}
const state = (verdict: MainCiState['verdict'], recovered: MainRun[] = []): MainCiState => ({ verdict, recovered, settled: verdict.kind === 'green' ? [77] : [] });

beforeEach(() => { _resetRedMainForTests(); _resetRedMainRepairsForTests(); peer.on = false; });

describe('runRedMainTick (PAN-7272)', () => {
  it('names the merges at the first red, tells their conversations, and runs the failed jobs again', async () => {
    const d = deps(state(red));
    await runRedMainTick(d);

    const message = d.announce.mock.calls[0]![1 as never] as unknown as string;
    expect(message).toContain('main is red since 9a780ad2f, being checked again');
    expect(message).toContain('tests/pan-7160-upload.spec.ts › Home: a failed upload');
    expect(message.indexOf('#7205')).toBeLessThan(message.indexOf('#7196'));
    expect(d.announce).toHaveBeenCalledWith(expect.any(String), expect.any(String), { needsYou: false, link: red.url });
    expect(d.tell.mock.calls.map((call) => (call as unknown as [unknown, MainMerge])[1].number)).toEqual([7205, 7196]);
    expect(d.rerunFailedJobs).toHaveBeenCalledWith('o/r', 77);
  });

  it('runs them again only once: not while they run, and not when they failed again', async () => {
    const running = deps(state({ ...red, rechecking: true }));
    await runRedMainTick(running);
    const again = deps(state({ ...red, attempt: 2, again: true, runAttempt: 2 }));
    await runRedMainTick(again);

    expect(running.rerunFailedJobs).not.toHaveBeenCalled();
    expect(again.rerunFailedJobs).not.toHaveBeenCalled();
    expect((again.tell.mock.calls[0] as unknown[])[2]).toContain('failed again, so it is no flaky test');
  });

  it('says it once per red run, and after a restart tells nobody twice', async () => {
    const d = deps(state({ ...red, rechecking: true }));
    await runRedMainTick(d);
    await runRedMainTick(d);
    expect(d.failedTests).toHaveBeenCalledTimes(1);
    _resetRedMainForTests();
    await runRedMainTick(d);
    expect(d.tell).toHaveBeenCalledTimes(2);
  });

  it('runs the failed jobs again although a conversation never answers', async () => {
    const d = deps(state(red), { tell: vi.fn(() => new Promise<boolean>(() => undefined)) });
    await runRedMainTick(d);
    expect(d.rerunFailedJobs).toHaveBeenCalledTimes(1);
  });

  it('says it on the next look when the entry could not be written', async () => {
    const d = deps(state({ ...red, rechecking: true }));
    d.announce.mockResolvedValueOnce('failed');
    await runRedMainTick(d);
    expect(d.tell).not.toHaveBeenCalled();
    await runRedMainTick(d);
    await runRedMainTick(d);
    expect(d.announce).toHaveBeenCalledTimes(2);
    expect(d.tell).toHaveBeenCalledTimes(2);
  });

  it('asks three times when GitHub refuses the re-run, then tells a person once', async () => {
    const d = deps(state(red), { rerunFailedJobs: vi.fn(async () => { throw new Error('502'); }) });
    for (let look = 0; look < 6; look += 1) await runRedMainTick(d);
    expect(d.rerunFailedJobs).toHaveBeenCalledTimes(3);
    expect(d.announce).toHaveBeenCalledTimes(2);
    expect(d.announce).toHaveBeenLastCalledWith(expect.any(String), expect.stringContaining('GitHub did not start the second check (502)'), expect.objectContaining({ needsYou: true }));
  });

  it('asks once although GitHub still shows the first attempt', async () => {
    const d = deps(state(red));
    await runRedMainTick(d);
    await runRedMainTick(d);
    expect(d.rerunFailedJobs).toHaveBeenCalledTimes(1);
  });

  // Review of #7291: a re-run joins the concurrency group of main and cancels the run that waits there.
  it('runs nothing again while a newer run is unfinished, and says that this one checks it', async () => {
    const d = deps(state({ ...red, newerRun: true }));
    await runRedMainTick(d);
    expect(d.rerunFailedJobs).not.toHaveBeenCalled();
    expect(d.announce).toHaveBeenCalledTimes(1);
    expect(d.announce.mock.calls[0]![1 as never]).toContain('and a newer run is checking it');
  });

  it('reads main again right before the re-run, because a merge starts a run at once', async () => {
    const answers = [state(red), state({ ...red, newerRun: true })];
    const d = deps(state(red), { state: async () => answers.shift()! });
    await runRedMainTick(d);
    expect(d.rerunFailedJobs).not.toHaveBeenCalled();
  });

  it('tells a person when the second attempt was cancelled and no newer run gives a verdict', async () => {
    const waiting = deps(state({ ...red, runAttempt: 2, newerRun: true }));
    await runRedMainTick(waiting);
    expect(waiting.announce).toHaveBeenCalledTimes(1);

    _resetRedMainForTests();
    const d = deps(state({ ...red, runAttempt: 2 }));
    await runRedMainTick(d);
    await runRedMainTick(d);
    expect(d.rerunFailedJobs).not.toHaveBeenCalled();
    expect(d.announce).toHaveBeenCalledTimes(1);
    expect(d.announce).toHaveBeenLastCalledWith(expect.any(String), expect.stringContaining('the second check was cancelled before it finished'), expect.objectContaining({ needsYou: true }));
  });

  it('checks a run again after its first failure, also when an earlier attempt was cancelled', async () => {
    const d = deps(state({ ...red, attempt: 2, runAttempt: 2 }));
    await runRedMainTick(d);
    expect(d.rerunFailedJobs).toHaveBeenCalledTimes(1);
    expect(d.announce.mock.calls[0]![1 as never]).toContain('being checked again');
  });

  it('knows the repairs while main is red, keeps them when a read fails, and forgets them when it is green', async () => {
    let now = state(red);
    const d = deps(now, { state: async () => now });
    expect(redMainRepairsKnown('overdeck')).toBe(false);
    d.repairs.mockResolvedValueOnce(['feature/pan-9', 'main-fix'].map((branch, number) => ({ branch, number, updatedAt: '2026-12-24T05:00:00Z' })));
    await runRedMainTick(d);
    expect([isRedMainRepair('PAN-9'), isRedMainRepair('pan-9'), isRedMainRepair('PAN-8')]).toEqual([true, true, false]);
    d.repairs.mockRejectedValueOnce(new Error('502'));
    await runRedMainTick(d);
    expect(isRedMainRepair('PAN-9')).toBe(true);
    now = state({ kind: 'green', sha: 'x' });
    await runRedMainTick(d);
    expect(isRedMainRepair('PAN-9')).toBe(false);
    expect(redMainRepairsKnown('overdeck')).toBe(true);
  });

  it('says every entry at a later look when it could not be written', async () => {
    let now = state(red);
    let at = Date.parse('2026-12-24T06:00:00Z');
    const refused = deps(now, { state: async () => now, now: () => at, rerunFailedJobs: vi.fn(async () => { throw new Error('502'); }), recordFlaky: vi.fn(async (): Promise<'written' | 'limit'> => 'limit') });
    const said = () => refused.announce.mock.calls.map(([id]) => id);
    await runRedMainTick(refused);
    await runRedMainTick(refused);
    refused.announce.mockResolvedValueOnce('failed');
    await runRedMainTick(refused);
    await runRedMainTick(refused);
    expect(said().filter((id) => id.endsWith(':unfinished'))).toHaveLength(2);

    now = state({ kind: 'green', sha: 'x' }, [recoveredRun]);
    refused.announce.mockResolvedValueOnce('failed').mockResolvedValueOnce('failed');
    refused.clear.mockClear();
    refused.clear.mockResolvedValueOnce(false);
    await runRedMainTick(refused);
    at += 60 * 60_000;
    await runRedMainTick(refused);
    await runRedMainTick(refused);
    expect(said().filter((id) => id.startsWith('red-main-ended:'))).toHaveLength(2);
    expect(said().filter((id) => id.startsWith('red-main-flaky:'))).toHaveLength(2);
    expect(refused.clear).toHaveBeenCalledTimes(8);
  });

  it('takes its entries out of Needs you when main is green, also those from before a restart', async () => {
    const d = deps(state({ kind: 'green', sha: 'x' }));
    await runRedMainTick(d);
    await runRedMainTick(d);
    expect(d.clear.mock.calls.map((call) => (call as unknown as string[])[0])).toEqual(['red-main:o/r:77:first', 'red-main:o/r:77:repair', 'red-main:o/r:77:again', 'red-main:o/r:77:unfinished']);
  });

  describe('one entry per red main (PAN-7331)', () => {
    const entry = (name: string, run = 77) => `red-main:o/r:${run}:${name}`;
    /** The entries that stand, across restarts of the dashboard. No conversation is reached. */
    function board(first: MainCiState) {
      const known = new Set<string>();
      const open = new Map<string, boolean>();
      let least = Infinity;
      const at = { now: first };
      const d = deps(first, {
        state: async () => at.now,
        announce: vi.fn(async (id: string, _message: string, options: { needsYou: boolean }): Promise<'new' | 'known' | 'failed'> => {
          if (known.has(id)) return 'known';
          known.add(id);
          if (id.startsWith('red-main:')) open.set(id, options.needsYou);
          return 'new';
        }),
        repeat: vi.fn(async (id: string, _message: string, options: { needsYou: boolean }) => { open.set(id, options.needsYou); return true; }),
        tell: vi.fn(async () => false),
        clear: vi.fn(async (id: string) => { open.delete(id); least = Math.min(least, open.size); return true; }),
      });
      return { d, open, look: async (next: MainCiState) => { at.now = next; await runRedMainTick(d); return [...open.keys()]; }, needsYou: () => [...open].flatMap(([id, asks]) => (asks ? [id] : [])), least: () => least };
    }
    const failedAgain = state({ ...red, attempt: 2, runAttempt: 2, again: true });
    const cancelled = state({ ...red, runAttempt: 2 });

    it.each([['in one process', false], ['after a restart', true]])('the second failure replaces the first entry, %s, and never leaves none', async (_name, restart) => {
      const b = board(state(red));
      expect(await b.look(state(red))).toEqual([entry('first')]);
      if (restart) _resetRedMainForTests();
      expect(b.needsYou()).toEqual([]);
      expect(await b.look(failedAgain)).toEqual([entry('again')]);
      expect(await b.look(failedAgain)).toEqual([entry('again')]);
      expect(b.needsYou()).toEqual([entry('again')]);
      expect(b.least()).toBeGreaterThan(0);
      // The first entry, that the authors are asked (once for the log, once in the feed), and that none of them was there.
      expect(b.d.announce).toHaveBeenCalledTimes(4);
    });

    it.each([['in one process', false], ['after a restart', true]])('"nobody checks it again" replaces the first entry and stays, %s', async (_name, restart) => {
      const b = board(state(red));
      await b.look(state(red));
      for (let look = 0; look < 3; look += 1) {
        if (restart) _resetRedMainForTests();
        expect(await b.look(cancelled)).toEqual([entry('unfinished')]);
        expect(b.needsYou()).toEqual([entry('unfinished')]);
      }
      // A person ran the failed jobs again: they run, then they fail.
      await b.look(state({ ...red, runAttempt: 3, rechecking: true }));
      expect(b.needsYou()).toEqual([]);
      expect(await b.look(state({ ...red, attempt: 3, runAttempt: 3, again: true }))).toEqual([entry('again')]);
    });

    // Review of #7340: the entry was cleared before the restart, and its id is still known.
    it.each([
      ['a person ran the failed jobs again', state({ ...red, runAttempt: 3, rechecking: true })],
      ['a newer run started', state({ ...red, runAttempt: 2, newerRun: true })],
    ])('one entry stands after a restart when %s', async (_name, next) => {
      const b = board(state(red));
      await b.look(state(red));
      expect(await b.look(cancelled)).toEqual([entry('unfinished')]);
      _resetRedMainForTests();
      expect(await b.look(next)).toEqual([entry('first')]);
      expect(await b.look(next)).toEqual([entry('first')]);
      expect(b.needsYou()).toEqual([]);
      expect(b.least()).toBe(1);
    });

    it('one entry stands at every look while GitHub refuses the re-run, across a restart', async () => {
      const b = board(state(red));
      b.d.rerunFailedJobs.mockRejectedValue(new Error('502'));
      for (let look = 0; look < 4; look += 1) await b.look(state(red));
      expect([...b.open.keys()]).toEqual([entry('unfinished')]);
      _resetRedMainForTests();
      for (let look = 0; look < 4; look += 1) expect(await b.look(state(red))).toHaveLength(1);
      expect([...b.open.keys()]).toEqual([entry('unfinished')]);
      expect(b.least()).toBe(1);
    });

    it('comes back when a quiet project wakes across a restart', async () => {
      const b = board(state(red));
      await b.look(state(red));
      expect(await b.look(state({ ...red, quiet: true }))).toEqual([]);
      _resetRedMainForTests();
      expect(await b.look(state({ ...red, rechecking: true }))).toEqual([entry('first')]);
    });

    // CodeRabbit on #7340.
    it('takes out later what it could not clear, also when the state changed twice meanwhile', async () => {
      const b = board(state(red));
      await b.look(state(red));
      const clear = b.d.clear.getMockImplementation()!;
      b.d.clear.mockResolvedValue(false);
      expect(await b.look(cancelled)).toEqual([entry('first'), entry('unfinished')]);
      expect(await b.look(state({ ...red, attempt: 3, runAttempt: 3, again: true }))).toEqual([entry('first'), entry('unfinished'), entry('repair'), entry('again')]);
      b.d.clear.mockImplementation(clear);
      const written = b.d.announce.mock.calls.length;
      expect(await b.look(state({ ...red, attempt: 3, runAttempt: 3, again: true }))).toEqual([entry('again')]);
      expect(b.d.announce).toHaveBeenCalledTimes(written);
    });

    it('takes everything out of a quiet project, also at a later look', async () => {
      const b = board(state(red));
      await b.look(state(red));
      const clear = b.d.clear.getMockImplementation()!;
      b.d.clear.mockResolvedValue(false);
      await b.look(cancelled);
      await b.look(state({ ...red, quiet: true }));
      b.d.clear.mockImplementation(clear);
      expect(await b.look(state({ ...red, quiet: true }))).toEqual([]);
    });

    it('says nothing about an old run that somebody runs again in a quiet project', async () => {
      const d = deps(state({ ...red, quiet: true }, [recoveredRun]), { failedTests: vi.fn(async () => Array.from({ length: 6 }, () => test)) });
      await runRedMainTick(d);
      for (const call of [d.announce, d.recordFlaky, d.failedTests]) expect(call).not.toHaveBeenCalled();
    });

    it('clears only what it wrote, once it knows what stands', async () => {
      const b = board(state(red));
      const many = (verdict: MainCiState) => ({ ...verdict, settled: Array.from({ length: 20 }, (_, run) => run) });
      await b.look(many(state(red)));
      b.d.clear.mockClear();
      await b.look(many(failedAgain));
      expect(b.d.clear.mock.calls.map(([id]) => id)).toEqual([entry('first'), entry('repair')]);
    });

    it('the entry of a newer red run replaces that of the older one', async () => {
      const b = board(state(red));
      await b.look(state(red));
      expect(await b.look({ ...state({ ...red, runId: 78, sha: 'bbbbbbbbbbbb' }), settled: [77] })).toEqual([entry('first', 78)]);
    });

    it('stays quiet where nobody works, says so only on the project page, and wakes again', async () => {
      const b = board(state(red));
      await b.look(state(red));
      b.d.rerunFailedJobs.mockClear();
      b.d.tell.mockClear();
      b.d.clear.mockClear();
      const quiet = state({ ...red, runId: 77, first: { sha: 'first00', url: 'u/first', since: '2026-12-06T08:00:00Z' }, quiet: true });
      expect(await b.look(quiet)).toEqual([]);
      expect(await b.look(quiet)).toEqual([]);
      expect(b.d.clear).toHaveBeenCalledTimes(1);
      expect(quietRedMain('overdeck')).toEqual({ sha: 'first00', url: 'u/first', since: '2026-12-06T08:00:00Z' });
      expect(await redMainHold('PAN-1', 9, { project: () => project, state: async () => quiet, prText: async () => '' })).toBeNull();
      expect(redMainRepairsKnown('overdeck')).toBe(true);

      expect(await b.look(state({ ...red, runAttempt: 2, rechecking: true }))).toEqual([entry('first')]);
      expect(quietRedMain('overdeck')).toBeNull();
      expect(b.d.rerunFailedJobs).not.toHaveBeenCalled();
      expect(b.d.tell).not.toHaveBeenCalled();
    });

    it('does nothing at all for a project that is quiet at the first look', async () => {
      const d = deps(state({ ...red, quiet: true }));
      await runRedMainTick(d);
      for (const call of [d.announce, d.tell, d.rerunFailedJobs, d.failedTests, d.merges, d.repairs]) expect(call).not.toHaveBeenCalled();
    });

    it('clears again at the next look when that could not be written', async () => {
      const b = board(state(red));
      await b.look(state(red));
      b.d.clear.mockResolvedValueOnce(false);
      await b.look(failedAgain);
      expect(await b.look(failedAgain)).toEqual([entry('again')]);
    });
  });

  describe('who a red main waits for (PAN-7478)', () => {
    const T = Date.parse('2026-12-24T06:00:00Z');
    const MIN = 60_000;
    const failedTwice = state({ ...red, attempt: 2, runAttempt: 2, again: true });
    const cancelled = state({ ...red, runAttempt: 2 });
    const repair = (number: number, minutesAgo: number): MainRepair => ({ branch: `feature/pan-${number}`, number, updatedAt: new Date(T - minutesAgo * MIN).toISOString() });

    /** What stands in the feed, across restarts, with a clock that the test moves. */
    function feed(overrides: Partial<RedMainTickDeps> = {}) {
      const known = new Set<string>();
      const rows = new Map<string, { message: string; needsYou: boolean; link?: string }>();
      const at = { now: T, state: failedTwice };
      const d = deps(failedTwice, {
        state: async () => at.state, now: () => at.now,
        announce: vi.fn(async (id: string, message: string, options: { needsYou: boolean; link?: string }): Promise<'new' | 'known' | 'failed'> => {
          if (known.has(id)) return 'known';
          known.add(id);
          rows.set(id, { message, ...options });
          return 'new';
        }),
        repeat: vi.fn(async (id: string, message: string, options: { needsYou: boolean; link: string }) => { rows.set(id, { message, ...options }); return true; }),
        clear: vi.fn(async (id: string) => { rows.delete(id); return true; }),
        ...overrides,
      });
      /** The one entry about the red run after a look. */
      const look = async (next?: MainCiState) => {
        if (next) at.state = next;
        await runRedMainTick(d);
        const standing = [...rows].filter(([id]) => id.startsWith('red-main:'));
        expect(standing.length).toBeLessThanOrEqual(1);
        const [id, row] = standing[0] ?? [];
        return id && row ? { ...row, name: id.split(':').at(-1) } : null;
      };
      return { d, at, look };
    }

    it.each([
      ['its failed jobs run again', state({ ...red, rechecking: true }), 'being checked again'],
      ['they are asked to run again now', state(red), 'being checked again'],
      ['a newer run checks it', state({ ...red, newerRun: true }), 'and a newer run is checking it'],
      ['it failed twice and a person runs it again', state({ ...red, attempt: 2, again: true, runAttempt: 3, rechecking: true }), 'being checked again'],
    ])('red and being checked: nobody is asked while %s, also after a restart', async (_, next, says) => {
      const f = feed();
      for (let start = 0; start < 2; start += 1) {
        const row = await f.look(next);
        expect(row).toMatchObject({ name: 'first', needsYou: false, link: red.url, message: expect.stringContaining(says) });
        expect(row!.message).not.toContain('no flaky test');
        _resetRedMainForTests();
      }
    });

    it('red with a repair running: the entry names it, and follows when another one takes over', async () => {
      const f = feed();
      f.d.repairs.mockResolvedValue([repair(9, 5), repair(8, 60)]);
      expect(await f.look()).toMatchObject({ name: 'repair', needsYou: false, message: 'overdeck: main is red since 9a780ad2f, and #8 repairs it. Failed: tests/pan-7160-upload.spec.ts › Home: a failed upload. Automatic merges wait until it is green.' });
      f.at.now = T + 61 * MIN;
      expect(await f.look()).toMatchObject({ name: 'repair', needsYou: false, message: expect.stringContaining('#9 repairs it') });
      _resetRedMainForTests();
      expect(await f.look()).toMatchObject({ name: 'repair', needsYou: false });
      expect(f.d.tell).not.toHaveBeenCalled();
      f.at.now = T + 116 * MIN;
      expect(await f.look()).toMatchObject({ name: 'repair', needsYou: false, message: expect.stringContaining('its authors were asked') });
      f.at.now = T + 146 * MIN;
      expect(await f.look()).toMatchObject({ name: 'again', needsYou: true });
    });

    it('a repair holds back a cancelled second check too', async () => {
      const f = feed();
      f.d.repairs.mockResolvedValue([repair(9, 5)]);
      expect(await f.look(cancelled)).toMatchObject({ name: 'repair', needsYou: false });
    });

    it.each([
      ['nobody touched for two hours', [repair(9, 121)]],
      ['was opened before main turned red', [{ ...repair(9, 0), updatedAt: '2026-12-24T03:59:00Z' }]],
    ])('a repair that %s holds nothing back, but still merges', async (_, repairs) => {
      const f = feed({ tell: vi.fn(async () => false) });
      f.d.repairs.mockResolvedValue(repairs);
      expect(await f.look()).toMatchObject({ name: 'again', needsYou: true });
      expect(isRedMainRepair('PAN-9')).toBe(true);
    });

    it('red twice without anyone on it: one entry asks a person, and says what to do', async () => {
      const f = feed({ tell: vi.fn(async () => false) });
      const row = await f.look();
      expect(row).toMatchObject({ name: 'again', needsYou: true, link: red.url });
      expect(row!.message).toBe('overdeck: main is broken and nobody repairs it. Failed twice at 9a780ad2f: tests/pan-7160-upload.spec.ts › Home: a failed upload. No pull request merges by itself until it is green. '
        + 'Start an agent on the repair, or ask the author of one of these changes: #7205 PAN-7160: upload (changed files near it); #7196 PAN-7178: other. The repair must say "Repairs main" in its pull request.');
      await f.look();
      expect(f.d.tell).toHaveBeenCalledTimes(2);
    });

    it('asks a person at once when no merge names a conversation', async () => {
      const f = feed({ merges: vi.fn(async () => []) });
      expect(await f.look()).toMatchObject({ name: 'again', needsYou: true, message: expect.stringContaining('Start an agent on the repair. The repair must') });
      expect(f.d.announce).toHaveBeenCalledTimes(1);
    });

    it('asks a person what to do when the second check was cancelled', async () => {
      expect(await feed().look(cancelled)).toMatchObject({
        name: 'unfinished', needsYou: true,
        message: 'overdeck: main is broken and is not checked again, because the second check was cancelled before it finished. No pull request merges by itself until it is green. Run the failed jobs again on GitHub, or merge a pull request that says "Repairs main".',
      });
    });

    it('gives an author that was reached 30 minutes, then asks a person', async () => {
      const f = feed({ tell: vi.fn(async (_project: unknown, merge: MainMerge) => merge.number === 7196) });
      expect(await f.look()).toMatchObject({ name: 'repair', needsYou: false, message: expect.stringContaining('and its authors were asked to repair it') });
      f.at.now = T + 29 * MIN;
      expect(await f.look()).toMatchObject({ name: 'repair', needsYou: false });
      f.at.now = T + 30 * MIN;
      expect(await f.look()).toMatchObject({ name: 'again', needsYou: true });
      expect(f.d.tell).toHaveBeenCalledTimes(2);
    });

    it('names the pull request once the author has one', async () => {
      const f = feed();
      await f.look();
      f.d.repairs.mockResolvedValue([repair(9, 0)]);
      expect(await f.look()).toMatchObject({ name: 'repair', message: expect.stringContaining('#9 repairs it') });
    });

    it('asks a person after a restart, because nobody knows when the authors were asked, and asks them no second time', async () => {
      const f = feed();
      await f.look();
      _resetRedMainForTests();
      expect(await f.look()).toMatchObject({ name: 'again', needsYou: true });
      expect(f.d.tell).toHaveBeenCalledTimes(2);
      expect(f.d.repeat).not.toHaveBeenCalled();
    });

    it('takes a conversation that does not answer in 20 seconds for reached', async () => {
      vi.useFakeTimers();
      try {
        const f = feed({ tell: vi.fn(() => new Promise<boolean>(() => undefined)) });
        const looked = f.look();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await looked).toMatchObject({ name: 'repair', needsYou: false });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('asks a person after all when nobody got it, although that is known only after the wait', async () => {
      vi.useFakeTimers();
      try {
        const answers: Array<(got: boolean) => void> = [];
        const f = feed({ tell: vi.fn(() => new Promise<boolean>((resolve) => { answers.push(resolve); })) });
        const looked = f.look();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await looked).toMatchObject({ name: 'repair' });
        for (const answer of answers) answer(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(await f.look()).toMatchObject({ name: 'again', needsYou: true });
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([['in one process', false], ['after a restart', true]])('asks the authors when the repair pull request is left, %s', async (_, restart) => {
      const f = feed();
      f.d.repairs.mockResolvedValue([repair(9, 5)]);
      expect(await f.look()).toMatchObject({ name: 'repair', message: expect.stringContaining('#9 repairs it') });
      expect(f.d.tell).not.toHaveBeenCalled();
      if (restart) _resetRedMainForTests();
      f.d.repairs.mockResolvedValue([]);
      expect(await f.look()).toMatchObject({ name: 'repair', needsYou: false, message: expect.stringContaining('its authors were asked') });
      expect(f.d.tell).toHaveBeenCalledTimes(2);
    });

    it('asks nobody while the repairs cannot be read, and keeps what stands', async () => {
      const lost = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const f = feed({ tell: vi.fn(async () => false) });
      f.d.repairs.mockRejectedValue(new Error('502'));
      expect(await f.look(state({ ...red, rechecking: true }))).toMatchObject({ name: 'first' });
      for (const next of [failedTwice, cancelled]) expect(await f.look(next)).toMatchObject({ name: 'first', needsYou: false });
      f.d.repairs.mockResolvedValueOnce([]);
      expect(await f.look(failedTwice)).toMatchObject({ name: 'again', needsYou: true });
      expect(await f.look(failedTwice)).toMatchObject({ name: 'again', needsYou: true });
      lost.mockRestore();
    });

    it('takes its entry back when Overdeck stops merging there by itself, and writes it again when it starts', async () => {
      const f = feed({ tell: vi.fn(async () => false) });
      expect(await f.look()).toMatchObject({ name: 'again' });
      f.d.projects = () => [{ ...project, role: 'show' as never }];
      f.d.clear.mockResolvedValueOnce(false);
      expect(await f.look()).not.toBeNull();
      expect(await f.look()).toBeNull();
      f.d.projects = () => [project];
      expect(await f.look()).toMatchObject({ name: 'again', needsYou: true });
    });

    it('green again: every entry leaves, from every state', async () => {
      for (const from of [state({ ...red, rechecking: true }), cancelled, failedTwice]) {
        _resetRedMainForTests();
        const f = feed();
        expect(await f.look(from)).not.toBeNull();
        expect(await f.look(state({ kind: 'green', sha: 'x' }))).toBeNull();
      }
    });
  });

  it('waits an hour when a flaky-test issue could not be written', async () => {
    let at = Date.parse('2026-12-24T06:00:00Z');
    const d = deps(state({ kind: 'green', sha: 'x' }, [recoveredRun]), { now: () => at, recordFlaky: vi.fn(async () => { throw new Error('403'); }) });
    await runRedMainTick(d);
    await runRedMainTick(d);
    expect(d.failedTests).toHaveBeenCalledTimes(1);
    at += 60 * 60_000;
    await runRedMainTick(d);
    expect(d.failedTests).toHaveBeenCalledTimes(2);
  });

  it('writes down the test that failed first when the second run is green, once per run', async () => {
    const d = deps(state({ kind: 'green', sha: 'x' }, [recoveredRun]));
    await runRedMainTick(d);
    await runRedMainTick(d);
    expect(d.failedTests).toHaveBeenCalledWith('o/r', 77, 1);
    expect(d.recordFlaky).toHaveBeenCalledTimes(1);
    expect(d.recordFlaky).toHaveBeenCalledWith('o/r', recoveredRun, test, 'o/r');
  });

  it('names a flaky test in the feed when no issue may be opened', async () => {
    const full = deps(state({ kind: 'green', sha: 'x' }, [recoveredRun]), { recordFlaky: vi.fn(async (): Promise<'written' | 'limit'> => 'limit') });
    await runRedMainTick(full);
    expect(full.announce).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('No issue was opened, because o/r got 3 such issues today'), expect.objectContaining({ needsYou: false }));
  });

  it('files no issues for an old run, nor for a run in which many tests failed', async () => {
    const old = deps(state({ kind: 'green', sha: 'x' }, [recoveredRun]), { now: () => Date.parse('2026-12-26T06:00:00Z') });
    await runRedMainTick(old);
    const broken = deps(state({ kind: 'green', sha: 'x' }, [recoveredRun]), { failedTests: vi.fn(async () => Array.from({ length: 6 }, () => test)) });
    await runRedMainTick(broken);
    expect(old.recordFlaky).not.toHaveBeenCalled();
    expect(broken.recordFlaky).not.toHaveBeenCalled();
    expect(broken.announce).toHaveBeenCalledTimes(1);
    expect(broken.announce).toHaveBeenCalledWith('red-main-recovered:o/r:77', expect.stringContaining('6 tests failed on main and passed'), expect.objectContaining({ needsYou: false }));
  });

  it('says when main is green again, and nothing while the verdict is unknown', async () => {
    let now = state(red);
    const d = deps(now, { state: async () => now });
    await runRedMainTick(d);
    now = state({ kind: 'unknown' });
    await runRedMainTick(d);
    expect(d.announce).toHaveBeenCalledTimes(1);
    now = state({ kind: 'green', sha: 'bbbbbbbbbbbb' });
    await runRedMainTick(d);
    await runRedMainTick(d);
    expect(d.announce).toHaveBeenCalledTimes(2);
    expect(d.announce).toHaveBeenLastCalledWith(expect.any(String), expect.stringContaining('green again'), { needsYou: false });
  });

  it('does nothing in a peer dashboard', async () => {
    peer.on = true;
    const d = deps(state(red));
    await runRedMainTick(d);
    expect(d.announce).not.toHaveBeenCalled();
  });
});

describe('a red main of a project of others (PAN-8099)', () => {
  const record = {
    projectKey: 'overdeck', repo: 'o/r', branch: 'main', headSha: 'abcdef1234', updatedAt: '2026-12-24T05:00:00Z',
    suites: { 1: { status: 'completed', conclusion: 'failure', htmlUrl: 'https://github.com/o/r/actions/runs/77' } },
  } as never;
  const ofOthers = (over: Partial<RedMainTickDeps> = {}) => {
    const stateRead = vi.fn(async () => state(red, [recoveredRun]));
    return { stateRead, d: deps(state(red), { state: stateRead, ofOthers: () => true, knownCi: () => record, localLog: vi.fn(async () => []), ...over }) };
  };

  it('is only shown, although Overdeck merges there: nothing is read, run again, filed or asked of a person', async () => {
    const { d, stateRead } = ofOthers();
    await runRedMainTick(d);
    await runRedMainTick(d);
    for (const ask of [stateRead, d.failedTests, d.merges, d.repairs, d.rerunFailedJobs, d.recordFlaky, d.tell]) expect(ask).not.toHaveBeenCalled();
    expect(d.announce.mock.calls).toEqual([['red-main-seen:o/r:abcdef1234', expect.stringContaining('main is red at abcdef123'), { needsYou: false, link: expect.any(String) }]]);
    // A merge does not wait to hear what repairs it.
    expect(redMainRepairsKnown('overdeck')).toBe(true);
  });

  it('clears the entries from before once, and at a later look those that could not be written', async () => {
    const { d } = ofOthers();
    d.clear.mockResolvedValueOnce(false);
    for (let look = 0; look < 3; look += 1) await runRedMainTick(d);
    const entry = (name: string) => `red-main:o/r:77:${name}`;
    expect(d.clear.mock.calls.map(([id]) => id)).toEqual([entry('first'), entry('repair'), entry('again'), entry('unfinished'), entry('first')]);
  });

  it('tries again at the next look while no CI record is known', async () => {
    let known: never | null = null;
    const { d } = ofOthers({ knownCi: () => known });
    await runRedMainTick(d);
    expect(d.clear).not.toHaveBeenCalled();
    known = record;
    await runRedMainTick(d);
    expect(d.clear).toHaveBeenCalledTimes(4);
  });

  it('holds a merge there as before', async () => {
    await runRedMainTick(ofOthers().d);
    await expect(redMainHold('PAN-1', 9, { project: () => project, state: async () => state(red), prText: async () => '' }))
      .resolves.toBe('waits because main is red since 9a780ad2f; only a pull request that repairs it merges now (https://github.com/o/r/actions/runs/77)');
  });
});

describe('redMainHold (PAN-7272)', () => {
  const hold = (verdict: MainCiState['verdict'], text = '') => redMainHold('PAN-1', 9, { project: () => project, state: async () => state(verdict), prText: async () => text });

  it('says in one sentence why the merge waits', async () => {
    await expect(hold(red)).resolves.toBe('waits because main is red since 9a780ad2f; only a pull request that repairs it merges now (https://github.com/o/r/actions/runs/77)');
    await expect(hold({ ...red, rechecking: true })).resolves.toContain('is being checked again');
  });

  it.each(['PAN-1: x\n\nRepairs main', 'Fixes run 77'])('lets a repair through: %j', async (text) => {
    await expect(hold(red, text)).resolves.toBeNull();
  });

  it('holds a merge on a red main also while its text cannot be read (PAN-7396)', async () => {
    const lost = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const error of [new NetworkPausedError('api.github.com', 'offline', Date.now()), new Error('HTTP 502')]) {
      await expect(redMainHold('PAN-1', 9, { project: () => project, state: async () => state(red), prText: async () => { throw error; } }))
        .resolves.toContain('main is red since 9a780ad2f; only a pull request that repairs it merges now (https://github.com/o/r/actions/runs/77), and GitHub does not say now whether this one does');
    }
    lost.mockRestore();
  });

  it('holds nothing when main is green or its state is unknown, or when a read fails', async () => {
    await expect(hold({ kind: 'green', sha: 'x' })).resolves.toBeNull();
    await expect(hold({ kind: 'unknown' })).resolves.toBeNull();
    await expect(redMainHold('PAN-1', 9, { project: () => { throw new Error('no config'); } })).resolves.toBeNull();
    await expect(redMainHold('PAN-1', 9, { project: () => null })).resolves.toBeNull();
  });
});

describe('what the patrol keeps over a restart (PAN-7437)', () => {
  const entries = new Map<string, { mark: string; value: unknown; at: number }>();
  const answered = <T>(value: T) => ({ value, confirmedAt: 1, restored: false });
  let unregister: () => void;
  /** The one push run that GitHub lists, with its first attempt. */
  let run: Partial<MainRun>;
  const listed = () => vi.mocked(runGh).mock.calls.filter(([args]) => args.some((arg) => arg.includes('/workflows/ci.yml/runs'))).length;

  beforeEach(() => {
    entries.clear();
    keepWatchedCi({
      get: (key, mark) => (entries.get(key)?.mark === mark ? entries.get(key)! : null),
      set: (key, mark, value) => void entries.set(key, { mark, value: JSON.parse(JSON.stringify(value)), at: Date.now() }), delete: (key) => void entries.delete(key),
    });
    run = { id: 77, head_sha: 'main-1', status: 'completed', run_attempt: 1, html_url: red.url, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' };
    vi.mocked(runGh).mockReset().mockImplementation(async (args) => ({ stdout: JSON.stringify(args.some((arg) => arg.includes('/pulls?')) ? [] : { workflow_runs: [run] }), stderr: '' }));
    unregister = setGitHubLocalState({
      defaultBranch: () => answered({ sha: 'main-1', checks: run.conclusion === 'success' ? 'success' : 'failure' }),
      openPullRequests: () => answered([]), finishedPullRequests: () => answered([]), pullRequest: () => null, refresh: async () => undefined,
    } as unknown as GitHubLocalState);
  });
  afterEach(() => {
    unregister();
    keepWatchedCi(null);
    vi.mocked(runGh).mockReset();
  });

  it.each([['quiet red', 'failure'], ['green', 'success']])('a kept %s saves the patrol its read, but a merge reads GitHub', async (_, conclusion) => {
    run.conclusion = conclusion;
    const patrol = deps(state(red), { state: undefined });
    await runRedMainTick(patrol);
    expect(listed()).toBe(1);

    _resetRedMainForTests();
    await runRedMainTick(patrol);
    expect(listed()).toBe(1);
    expect(heldRedCi(project, null)).toBeNull();

    // Somebody pushed a moment ago, and the local state does not know it yet.
    run = { ...run, conclusion: 'failure', head_sha: 'main-2', created_at: new Date().toISOString() };
    await expect(redMainHold('PAN-1', null, { project: () => project })).resolves.toContain('main is red since main-2');
    expect(listed()).toBe(2);
  });

  it('a merge takes no answer about main that another merge read, and its own one only once (PAN-7519)', async () => {
    run.conclusion = 'success';
    // As the queue does it: it asks in an event of its own, and then begins the merge, which asks in the next one.
    const ask = (id: string) => withGitHubEvent('merge', 'PAN-1', () => redMainHold(id, null, { project: () => project }));
    const merge = async (id: string) => [await ask(id.toLowerCase()), await ask(id)];
    expect(await merge('PAN-1')).toEqual([null, null]);
    expect(listed()).toBe(1);
    // Main turns red a moment later, and neither the watch nor the local state knows it yet.
    run = { ...run, conclusion: 'failure', head_sha: 'main-2', created_at: new Date().toISOString() };
    expect(await merge('PAN-2')).toEqual([expect.stringContaining('main is red since main-2'), expect.stringContaining('main is red since main-2')]);
    expect(listed()).toBe(2);
    // A batch belongs to no single issue, so it reads each time.
    vi.mocked(getProjectSync).mockReturnValue({ name: 'p', path: '/p', github_repo: project.repo, issue_prefix: 'PAN' } as never);
    try {
      await redMainProjectHold(project.key);
      await redMainProjectHold(project.key);
    } finally {
      vi.mocked(getProjectSync).mockReset();
    }
    expect(listed()).toBe(4);
  });

  it('a recovered run that was written down is left alone, and one that was not is handled', async () => {
    const d = deps(state({ kind: 'green', sha: 'x' }, [recoveredRun]), { recordFlaky: vi.fn(async (): Promise<'written' | 'limit'> => 'written').mockRejectedValueOnce(new Error('403')) });
    vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined);
    await runRedMainTick(d);
    _resetRedMainForTests();
    await runRedMainTick(d);
    expect(d.failedTests).toHaveBeenCalledTimes(2);
    expect(d.recordFlaky).toHaveBeenCalledTimes(2);
    _resetRedMainForTests();
    await runRedMainTick(d);
    expect(d.failedTests).toHaveBeenCalledTimes(2);
    expect(d.recordFlaky).toHaveBeenCalledTimes(2);
  });
});

describe('recordFlakyTest (PAN-7272)', () => {
  const title = 'Flaky on main: tests/pan-7160-upload.spec.ts › Home: a failed upload';
  const fakeGh = (known: unknown[], related: unknown[] = []) => vi.fn(async (args: string[]) => (args[1] === 'list' ? JSON.stringify(args.some((arg) => arg.includes('Flaky on main')) ? known : related) : ''));
  const bodyOf = (gh: ReturnType<typeof fakeGh>, verb: string) => { const call = gh.mock.calls.map(([args]) => args).find((args) => args[1] === verb); return call?.[call.indexOf('--body') + 1]; };

  // All three red runs of 2026-12-24 had an issue in somebody's own words, and two were repaired already.
  it('opens an issue that points at those which name the test file already', async () => {
    const gh = fakeGh([], [{ number: 7210 }]);
    await recordFlakyTest('o/r', { id: 77 }, test, 'o/r', gh);
    expect(gh).toHaveBeenCalledWith(expect.arrayContaining(['create', title]));
    expect(bodyOf(gh, 'create')).toContain('Issues that name this test file already: #7210.');
  });

  it('adds the run to its own issue, keeps the pointers, and opens a closed one again', async () => {
    const gh = fakeGh([{ number: 9, title, state: 'CLOSED', body: flakyIssueBody(test, 'o/r', ['70'], [7210, 7212]) }]);
    await recordFlakyTest('o/r', { id: 77 }, test, 'o/r', gh);
    expect(bodyOf(gh, 'edit')).toBe(flakyIssueBody(test, 'o/r', ['70', '77'], [7210, 7212]));
    expect(gh).toHaveBeenCalledWith(['issue', 'reopen', '9', '--repo', 'o/r']);
    // Opened first: a reopen that fails is tried again, because the text does not name the run yet.
    expect(gh.mock.calls.map(([args]) => args[1]).filter((verb) => verb !== 'list')).toEqual(['reopen', 'edit']);
  });

  it('opens at most three new issues in 24 hours, also while the search is behind, and still counts known ones', async () => {
    const at = Date.parse('2026-12-24T12:00:00Z');
    const other = (name: string) => ({ ...test, name });
    const late = fakeGh([]);
    for (const [name, answer] of [['a', 'written'], ['b', 'written'], ['c', 'written'], ['d', 'limit']] as const) {
      await expect(recordFlakyTest('o/r', { id: 77 }, other(name), 'o/r', late, at)).resolves.toBe(answer);
    }
    expect(late.mock.calls.filter(([args]) => args[1] === 'create')).toHaveLength(3);
    // Two that the search lists already and one that it does not list yet are three.
    _resetRedMainForTests();
    const at2 = [1, 2].map((n) => ({ number: n, title: `Flaky on main: ${n}`, state: 'OPEN', body: '', createdAt: '2026-12-24T08:00:00Z' }));
    await expect(recordFlakyTest('o/r', { id: 77 }, other('e'), 'o/r', fakeGh(at2), at)).resolves.toBe('written');
    await expect(recordFlakyTest('o/r', { id: 77 }, other('f'), 'o/r', fakeGh(at2), at)).resolves.toBe('limit');
    // After a restart the dates on GitHub are the count.
    _resetRedMainForTests();
    const issue = (n: number, createdAt: string) => ({ number: n, title: `Flaky on main: ${n}`, state: 'OPEN', body: '', createdAt });
    const today = [1, 2, 3].map((n) => issue(n, '2026-12-24T08:00:00Z'));
    await expect(recordFlakyTest('o/r', { id: 78 }, test, 'o/r', fakeGh(today), at)).resolves.toBe('limit');
    await expect(recordFlakyTest('o/r', { id: 78 }, test, 'o/r', fakeGh([...today, { ...issue(4, '2026-12-01T08:00:00Z'), title, body: flakyIssueBody(test, 'o/r', ['70']) }]), at)).resolves.toBe('written');
    await expect(recordFlakyTest('o/r', { id: 78 }, test, 'o/r', fakeGh([1, 2, 3].map((n) => issue(n, '2026-12-23T08:00:00Z'))), at)).resolves.toBe('written');
  });

  // PAN-8020: the code repository may have issue 9 too, and it is somebody else's.
  it('keeps its issues where the tickets are, and links the runs of the code repository', async () => {
    const gh = fakeGh([{ number: 9, title, state: 'CLOSED', body: flakyIssueBody(test, 'o/code', ['70']) }]);
    await recordFlakyTest('o/code', { id: 77 }, test, 'o/tickets', gh);
    await recordFlakyTest('o/code', { id: 78 }, { ...test, name: 'new' }, 'o/tickets', gh);
    const calls = gh.mock.calls.map(([args]) => args);
    expect(new Set(calls.map((args) => args[1]))).toEqual(new Set(['list', 'reopen', 'edit', 'create']));
    for (const args of calls) expect(args[args.indexOf('--repo') + 1]).toBe('o/tickets');
    expect(bodyOf(gh, 'edit')).toContain('https://github.com/o/code/actions/runs/77');
    expect(bodyOf(gh, 'create')).toContain('https://github.com/o/code/actions/runs/78');
  });

  it('never counts one run twice', async () => {
    const gh = fakeGh([{ number: 9, title, state: 'OPEN', body: flakyIssueBody(test, 'o/r', ['77']) }]);
    await recordFlakyTest('o/r', { id: 77 }, test, 'o/r', gh);
    expect(gh).toHaveBeenCalledTimes(1);
  });
});

describe('flakyIssueBody (PAN-7272)', () => {
  it('counts the runs', () => {
    const body = flakyIssueBody(test, 'o/r', ['70', '77']);
    expect(body).toContain('<!-- overdeck-flaky-main runs=70,77 -->');
    expect(body).toContain('**Count: 2**');
    expect(body).toContain('actions/runs/77');
  });
});
