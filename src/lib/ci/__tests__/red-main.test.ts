import { describe, expect, it, vi } from 'vitest';
import { failedTestsInLog, isLiveRepair, nearnessOf, readFailedTests, readMainCiState, readMergesSince, readRepairs, repairsMain, type MainRun, type RedMain } from '../red-main.js';

const run = (id: number, conclusion: string | null, extra: Partial<MainRun> = {}): MainRun =>
  ({ id, head_sha: `sha${id}`, status: conclusion === null ? 'in_progress' : 'completed', conclusion, run_attempt: 1, html_url: `u/${id}`, updated_at: '2026-12-24T05:00:00Z', ...extra });
const read = (runs: MainRun[], attempts: Record<string, string> = {}) => readMainCiState('o/r', 'main', async (path) => {
  const attempt = /runs\/(\d+)\/attempts\/(\d+)$/.exec(path);
  return attempt ? { conclusion: attempts[`${attempt[1]}/${attempt[2]}`] ?? null } : { workflow_runs: runs };
});

describe('readMainCiState (PAN-7272)', () => {
  it('is red at the first failure, and names the last green commit', async () => {
    expect((await read([run(3, null), run(2, 'failure'), run(1, 'success')])).verdict)
      .toEqual({ kind: 'red', sha: 'sha2', runId: 2, url: 'u/2', attempt: 1, again: false, runAttempt: 1, newerRun: true, rechecking: false, lastGreenSha: 'sha1', first: { sha: 'sha2', url: 'u/2', since: null }, quiet: false });
  });

  it.each([['cancelled', false], [null, true]])('tells a newer run that ended (%s) from one that will give a verdict', async (conclusion, newerRun) => {
    expect((await read([run(3, conclusion), run(2, 'failure'), run(1, 'success')])).verdict).toMatchObject({ kind: 'red', runId: 2, newerRun });
  });

  it('counts only attempts that failed: a cancelled first attempt is no first failure', async () => {
    expect((await read([run(2, 'failure', { run_attempt: 2 }), run(1, 'success')], { '2/1': 'cancelled' })).verdict).toMatchObject({ attempt: 2, again: false });
    expect((await read([run(2, 'failure', { run_attempt: 3 }), run(1, 'success')], { '2/1': 'failure', '2/2': 'cancelled' })).verdict).toMatchObject({ attempt: 3, again: true });
  });

  it('names the open pull requests that repair the run, and none of a fork', async () => {
    const pr = (ref: string, title: string, body: string | null, repo = 'O/r') => ({ number: Number(ref.split('-').pop()), updated_at: '2026-12-24T05:00:00Z', title, body, head: { ref, repo: { full_name: repo } } });
    expect(await readRepairs('o/r', { runId: 77 }, async () => [
      pr('feature/pan-1', 'PAN-1: x', 'Repairs main'), pr('feature/pan-2', 'PAN-2: fixes run 77', null), pr('feature/pan-3', 'PAN-3: x', 'run 778'),
      pr('feature/pan-4', 'PAN-4: x', 'Repairs main', 'someone/r'), { ...pr('feature/pan-5', 'x', 'Repairs main'), head: { ref: 'feature/pan-5', repo: null } },
    ])).toEqual([1, 2].map((number) => ({ branch: `feature/pan-${number}`, number, updatedAt: '2026-12-24T05:00:00Z' })));
  });

  it.each([
    ['moved a moment ago', '2026-12-24T05:59:00Z', '2026-12-24T04:00:00Z', true],
    ['moved two hours ago', '2026-12-24T04:00:00Z', '2026-12-24T04:00:00Z', true],
    ['was left more than two hours ago', '2026-12-24T03:59:59Z', '2026-12-24T03:00:00Z', false],
    ['did not move since main is red', '2026-12-24T05:00:00Z', '2026-12-24T05:30:00Z', false],
    ['moved lately, and nobody knows since when main is red', '2026-12-24T05:00:00Z', null, true],
    ['has no date', '', null, false],
  ])('a repair that %s (PAN-7478)', (_, updatedAt, since, live) => {
    expect(isLiveRepair({ updatedAt }, { first: { sha: 'x', url: 'u', since } }, Date.parse('2026-12-24T06:00:00Z'))).toBe(live);
  });

  it('never takes a cancelled run for red', async () => {
    expect((await read([run(3, 'cancelled'), run(2, 'cancelled'), run(1, 'success')])).verdict).toEqual({ kind: 'green', sha: 'sha1' });
  });

  it('stays red while the failed jobs run again: GitHub clears the conclusion of the run', async () => {
    expect((await read([run(2, null, { run_attempt: 2 }), run(1, 'success')], { '2/1': 'failure' })).verdict).toMatchObject({ kind: 'red', runId: 2, attempt: 1, rechecking: true });
  });

  it('stays red when that second attempt was cancelled', async () => {
    expect((await read([run(2, 'cancelled', { run_attempt: 2 }), run(1, 'success')], { '2/1': 'failure' })).verdict).toMatchObject({ kind: 'red', runId: 2, rechecking: false, attempt: 1, runAttempt: 2 });
  });

  it('is green again after a green second attempt, and names that run as recovered', async () => {
    const state = await read([run(2, 'success', { run_attempt: 2 }), run(1, 'success')]);
    expect(state.verdict).toEqual({ kind: 'green', sha: 'sha2' });
    expect(state.recovered.map((r) => r.id)).toEqual([2]);
  });

  it('is unknown, never red, when no run has decided', async () => {
    expect((await read([run(2, null), run(1, 'cancelled')])).verdict).toEqual({ kind: 'unknown' });
  });

  it('is red since the first failure after the last green commit', async () => {
    const at = (day: number) => ({ created_at: `2026-12-0${day}T08:00:00Z` });
    expect((await read([run(4, 'failure', at(4)), run(3, 'cancelled', at(3)), run(2, 'failure', at(2)), run(1, 'success', at(1)), run(0, 'failure', at(1))])).verdict)
      .toMatchObject({ runId: 4, sha: 'sha4', first: { sha: 'sha2', url: 'u/2', since: '2026-12-02T08:00:00Z' } });
  });

  it('names the older red runs, so that their entries can go', async () => {
    expect((await read([run(4, 'failure'), run(3, 'failure'), run(1, 'success')])).settled).toEqual([3]);
  });

  describe('a branch nobody works on (PAN-7331)', () => {
    const now = Date.parse('2026-12-24T12:00:00Z');
    const quiet = async (pushed: string | undefined, prs: () => unknown, extra: MainRun[] = []) => {
      const api = vi.fn(async (path: string) => (path.includes('/pulls?') ? prs() : { workflow_runs: [...extra, run(2, 'failure', { created_at: pushed, updated_at: '2026-12-24T11:00:00Z' }), run(1, 'success')] }));
      const { verdict } = await readMainCiState('o/r', 'main', api, now);
      return { quiet: verdict.kind === 'red' && verdict.quiet, since: verdict.kind === 'red' && verdict.first.since, reads: api.mock.calls.length };
    };

    it('is quiet a week after the last push and the last new pull request, although a re-run is recent', async () => {
      expect(await quiet('2026-12-06T08:00:00Z', () => [{ created_at: '2026-12-01T08:00:00Z' }])).toEqual({ quiet: true, since: '2026-12-06T08:00:00Z', reads: 2 });
      expect(await quiet('2026-12-06T08:00:00Z', () => [])).toMatchObject({ quiet: true });
    });

    it('wakes when somebody merges or opens a pull request', async () => {
      expect(await quiet('2026-12-06T08:00:00Z', () => [{ created_at: '2026-12-24T11:59:00Z' }])).toMatchObject({ quiet: false });
      expect(await quiet('2026-12-06T08:00:00Z', () => [], [run(3, null, { created_at: '2026-12-24T11:59:00Z' })])).toMatchObject({ quiet: false });
    });

    it('asks for no pull request while the last push is recent', async () => {
      expect(await quiet('2026-12-20T08:00:00Z', () => [])).toMatchObject({ quiet: false, reads: 1 });
    });

    it('counts as active when it cannot be told', async () => {
      expect(await quiet('2026-12-06T08:00:00Z', () => { throw new Error('502'); })).toMatchObject({ quiet: false });
      expect(await quiet(undefined, () => [])).toMatchObject({ quiet: false });
    });
  });

  it('goes back to the first of several red runs for the last green commit', async () => {
    expect((await read([run(4, 'failure'), run(3, 'failure'), run(2, 'cancelled'), run(1, 'success')])).verdict).toMatchObject({ runId: 4, lastGreenSha: 'sha1' });
  });
});

const PLAYWRIGHT = [
  '2026-12-24T04:51:45.0045479Z   \u001b[31m✘\u001b[39m   86 tests/pan-7160-attachment-upload.spec.ts:221:1 › Home: a failed upload can be left out (2.1m)',
  '2026-12-24T04:52:01.0454758Z   1) tests/pan-7160-attachment-upload.spec.ts:221:1 › Home: a failed upload can be left out ─────',
  '2026-12-24T04:52:02.0454758Z   1) tests/pan-7160-attachment-upload.spec.ts:221:1 › Home: a failed upload can be left out',
  '2026-12-24T04:52:01.0470098Z   1 failed',
].join('\n');

describe('failedTestsInLog (PAN-7272)', () => {
  it('reads a Playwright failure once', () => {
    expect(failedTestsInLog(PLAYWRIGHT)).toEqual([{ file: 'tests/pan-7160-attachment-upload.spec.ts', name: 'Home: a failed upload can be left out' }]);
  });
  it('reads a Vitest failure with its project name', () => {
    expect(failedTestsInLog('2026-12-24T04:52:01.0Z  \u001b[41m FAIL \u001b[49m |root| src/lib/__tests__/a.test.ts > group > case')).toEqual([{ file: 'src/lib/__tests__/a.test.ts', name: 'group > case' }]);
  });
  it('finds none in a failed build', () => expect(failedTestsInLog('error TS2322: Type\nProcess completed with exit code 1')).toEqual([]));
});

describe('readFailedTests (PAN-7272)', () => {
  it('names the test of the failed shard, without the job that only sums up', async () => {
    const jobs = [{ id: 1, name: 'test-e2e-shard (1/4)', conclusion: 'failure' }, { id: 2, name: 'test-e2e', conclusion: 'failure' }, { id: 3, name: 'build', conclusion: 'success' }];
    const readLog = vi.fn(async (path: string) => (path.includes('/1/') ? PLAYWRIGHT : 'test-e2e-shard: failure'));
    expect(await readFailedTests('o/r', 9, 1, async () => ({ jobs }), readLog)).toEqual([
      { job: 'test-e2e-shard (1/4)', file: 'tests/pan-7160-attachment-upload.spec.ts', name: 'Home: a failed upload can be left out' },
    ]);
  });
  it('names the job when its log cannot be read', async () => {
    expect(await readFailedTests('o/r', 9, 1, async () => ({ jobs: [{ id: 1, name: 'build (22)', conclusion: 'failure' }] }), async () => { throw new Error('404'); }))
      .toEqual([{ job: 'build (22)', file: null, name: null }]);
  });
});

describe('nearnessOf (PAN-7272)', () => {
  const e2e = [{ job: 'e2e', file: 'tests/pan-7160-attachment-upload.spec.ts', name: 'x' }];
  const unit = [{ job: 'unit', file: 'src/lib/ci/__tests__/checks.test.ts', name: 'x' }];
  it.each([
    ['the failed test itself', ['src/dashboard/frontend/tests/pan-7160-attachment-upload.spec.ts'], 'PAN-1: x', e2e, 2],
    ['the issue the test is named after', ['src/a.ts'], 'PAN-7160: x', e2e, 1],
    ['the source of the test', ['src/other/checks.ts'], 'PAN-1: x', unit, 1],
    ['a file beside the source', ['src/lib/ci/other.ts'], 'PAN-1: x', unit, 1],
    ['something else', ['src/lib/cloister/other.ts'], 'PAN-716: x', [...e2e, ...unit], 0],
  ] as const)('%s', (_name, files, title, tests, near) => expect(nearnessOf(files, title, tests)).toBe(near));
});

describe('readMergesSince (PAN-7272)', () => {
  const red: RedMain = { kind: 'red', sha: 'b', runId: 9, url: 'u', attempt: 1, rechecking: false, lastGreenSha: 'a' };
  const api = async (path: string) => {
    if (path.includes('/compare/')) return { commits: [
      { sha: '1', commit: { message: 'PAN-1: oldest (#11)\n\nbody' } }, { sha: '2', commit: { message: 'PAN-2: near (#12)' } },
      { sha: '3', commit: { message: 'chore(workspace): flywheel state' } }, { sha: '4', commit: { message: 'PAN-4: newest (#14)' } },
    ] };
    if (path.includes('/files')) return [{ filename: path.includes('/12/') ? 'src/lib/ci/x.ts' : 'README.md' }];
    return [{ commit: { message: 'a\n\nOverdeck-Conversation: conv-old' } }, { commit: { message: 'b\n\nOverdeck-Conversation: conv-new' } }];
  };
  it('lists merges only, the near one on top, then the newest', async () => {
    const merges = await readMergesSince('o/r', red, [{ job: 'u', file: 'src/lib/ci/__tests__/y.test.ts', name: '' }], api);
    expect(merges.map((merge) => merge.number)).toEqual([12, 14, 11]);
    expect(merges[0]).toMatchObject({ nearness: 1, conversations: ['conv-new', 'conv-old'] });
  });
});

describe('repairsMain (PAN-7272)', () => {
  it.each([['Repairs main', true], ['this repairs main.', true], ['Fixes https://github.com/o/r/actions/runs/51509915801', true], ['run 515099158012', false], ['main repairs', false], ['', false]])('%s: %s', (text, answer) => {
    expect(repairsMain(text, { runId: 51509915801 })).toBe(answer);
  });
});
