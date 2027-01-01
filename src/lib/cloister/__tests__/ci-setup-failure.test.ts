/** PAN-7556: which failed CI jobs say that no test ran, and what the relay does with them. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NETWORK_ERROR } from '../../../../scripts/ci/install-deps.mjs';
import { collectCheckRunFailures } from '../ci-check-run-failures.js';
import { COLLECTOR_STEP, decideSetupFailure, namesNetworkError, readSetupVerdict, rerunFailedJobsOnce, SETUP_FAILED_STEP, type ActionsJob, type SetupVerdict } from '../ci-setup-failure.js';

const runGh = vi.hoisted(() => vi.fn());
vi.mock('../../github-quota/run-gh.js', () => ({
  runGh: async (args: string[], options: { pick?: (json: unknown) => string }) => {
    const answer = await runGh(args);
    return { stdout: options.pick ? options.pick(answer) : String(answer) };
  },
}));

const at = (second: number) => `2026-12-27T08:00:${String(second).padStart(2, '0')}Z`;
const line = (second: number, text: string) => `${at(second).replace('Z', '.1234567Z')} ${text}`;
const LINE = `##[error]${SETUP_FAILED_STEP}, unless the error above names another cause. No test ran.`;
/** A job with these steps, one per 10 s, each printing its text. */
const job = (...steps: Array<[name: string, conclusion: string, output?: string]>): { job: ActionsJob; log: string } => ({
  job: { run_id: 7, run_attempt: 1, steps: steps.map(([name, conclusion], index) => ({ name, conclusion, started_at: at(index * 10), completed_at: at(index * 10 + 5) })) },
  log: steps.flatMap(([, , output], index) => (output ? output.split('\n').map((text) => line(index * 10 + 2, text)) : [])).join('\n'),
});
const verdictOf = ({ job: read, log }: ReturnType<typeof job>) => readSetupVerdict(read, log, 5);

describe('readSetupVerdict', () => {
  it('is a setup failure when the step ran and the failed step names a network error', () => {
    expect(verdictOf(job(['Set up job', 'success'], ['Run actions/checkout@v4', 'failure', 'fatal: RPC failed; curl 28 Operation too slow'], [SETUP_FAILED_STEP, 'success', LINE])))
      .toEqual({ setup: { kind: 'setup', runId: 7, attempt: 1, suiteId: 5 }, excerpt: `${SETUP_FAILED_STEP}\n\nRun actions/checkout@v4:\nfatal: RPC failed; curl 28 Operation too slow` });
  });

  it('is a setup failure when the packages of npx-replace-linux could not be downloaded (PAN-7650)', () => {
    const npm = "npm error command sh -c node ./script/install\nnpm error Error: connect ETIMEDOUT 150.171.109.117:443\nnpm error   code: 'ETIMEDOUT',";
    const incident = job(['Pack the bare-host subject', 'success'], ['Download the packages of the subject', 'failure', npm], [SETUP_FAILED_STEP, 'success', LINE], ['npx replace smoke', 'skipped']);
    expect(verdictOf(incident)?.setup.kind).toBe('setup');
    expect(decideSetupFailure([verdictOf(incident)!], 5)).toBe('rerun');
  });

  it.each([
    ['a test that prints the line', job(['Test', 'failure', `${LINE}\nECONNREFUSED`], [SETUP_FAILED_STEP, 'skipped'])],
    ['a setup step that failed for another reason, such as a missing ref', job(['Run actions/checkout@v4', 'failure', "fatal: couldn't find remote ref refs/heads/x"], [SETUP_FAILED_STEP, 'success', LINE])],
    ['a network error that an earlier step got over', job(['Install dependencies', 'success', 'error: x@1: 403 Forbidden'], ['Install tmux', 'failure', 'E: Unable to locate package tmux'], [SETUP_FAILED_STEP, 'success', LINE])],
    ['a network error that only the script of the step names', job(['Install Chromium', 'failure', '##[group]Run ./.github/actions/chromium\necho "timed out after 300 s"\n##[endgroup]\ndied'], [SETUP_FAILED_STEP, 'success', LINE])],
    ['a job without a failed step', job(['Test', 'success'])],
  ])('is nothing for %s', (_label, failed) => { expect(verdictOf(failed)).toBeNull(); });

  it('is a collector when the first failed step only collects', () => {
    expect(verdictOf(job([COLLECTOR_STEP, 'failure', 'dist: failure']))).toEqual({ setup: { kind: 'collector', runId: 7, attempt: 1, suiteId: 5 } });
  });
});

describe('namesNetworkError', () => {
  it.each([
    'curl: (28) Failed to connect to github.com port 443 after 134577 ms: Could not connect to server', 'curl: (22) The requested URL returned error: 503',
    "##[error]The action 'Run actions/checkout@v4' has timed out after 6 minutes.", "E: Failed to fetch http://x/InRelease  Temporary failure resolving 'x'",
    'WARNING: Retrying: ReadTimeoutError("HTTPSConnectionPool: Read timed out.")', 'npm error code ECONNRESET', 'TypeError: fetch failed',
  ])('finds one in: %s', (text) => { expect(namesNetworkError(text)).toBe(true); });

  it.each(['##[error]Process completed with exit code 1.', 'curl: (22) The requested URL returned error: 404', '512 packages installed'])('finds none in: %s', (text) => {
    expect(namesNetworkError(text)).toBe(false);
  });

  it('knows every error that install-deps.mjs calls the network', () => {
    for (const text of ['x: 403 Forbidden', 'GET x - 502', 'npm error code E429', ...NETWORK_ERROR.source.match(/\bE[A-Z_]{5,}|Connection(?:Refused|Closed)|FailedToOpenSocket|socket hang up/g)!]) {
      expect(NETWORK_ERROR.test(text) && namesNetworkError(text), text).toBe(true);
    }
  });
});

describe('decideSetupFailure', () => {
  const setup = (change: Partial<SetupVerdict> = {}) => ({ setup: { kind: 'setup', runId: 7, attempt: 1, suiteId: 5, ...change } as SetupVerdict });
  const collector = setup({ kind: 'collector' });

  it.each([
    ['holds until the suite has finished', [setup(), collector], undefined, 'hold'],
    ['holds when another suite finished', [setup()], 6, 'hold'],
    ['holds when the finished suite has only a collector', [setup(), setup({ kind: 'collector', suiteId: 6 })], 6, 'hold'],
    ['runs again when the suite of a setup failure finished', [setup(), collector], 5, 'rerun'],
    ['reports the second attempt', [setup({ attempt: 2 }), collector], 5, 'report'],
    ['reports a setup failure beside any other failure', [setup(), {}], 5, 'report'],
    ['reports collectors alone', [collector], 5, 'report'],
    ['reports when nothing is known', [], 5, 'report'],
  ] as const)('%s', (_label, failures, finished, decision) => { expect(decideSetupFailure(failures, finished)).toBe(decision); });
});

describe('collectCheckRunFailures reads the steps of a job only when a log has the line', () => {
  const failed = job(['Install ripgrep', 'failure', 'curl: (28) Failed to connect'], [SETUP_FAILED_STEP, 'success', LINE]);
  const collect = (runs: Array<{ id: number; name: string; conclusion: string; suite?: number }>, answers: Record<number, { job: ActionsJob; log: string }>) => {
    runGh.mockImplementation(async ([, ...args]: string[]) => {
      const path = args.at(-1)!;
      if (path.includes('/check-runs')) return [{ check_runs: runs.map(({ suite = 5, ...run }) => ({ ...run, app: { slug: 'github-actions' }, check_suite: { id: suite } })) }];
      const [, id, logs] = /jobs\/(\d+)(\/logs)?$/.exec(path)!;
      return logs ? answers[Number(id)]!.log : answers[Number(id)]!.job;
    });
    return collectCheckRunFailures('o', 'r', 'head');
  };
  const jobReads = () => runGh.mock.calls.map(([args]) => (args as string[]).at(-1)!).filter((path) => /jobs\/\d+$/.test(path));
  beforeEach(() => { runGh.mockReset(); });

  it('gives a verdict to the setup failure and to the job that collects it, and none to a red test', async () => {
    const failures = await collect(
      [{ id: 11, name: 'dist', conclusion: 'failure' }, { id: 12, name: 'build (22)', conclusion: 'failure' }, { id: 13, name: 'mobile', conclusion: 'failure' }],
      { 11: failed, 12: job([COLLECTOR_STEP, 'failure', 'dist: failure']), 13: job(['Test', 'failure', 'FAIL a.test.ts'], [SETUP_FAILED_STEP, 'skipped']) },
    );
    expect(failures!.map(({ name, setup }) => [name, setup?.kind])).toEqual([['dist', 'setup'], ['build (22)', 'collector'], ['mobile', undefined]]);
    expect(failures![0]!.excerpt).toMatch(new RegExp(`^${SETUP_FAILED_STEP}`));
    expect(failures![0]).not.toHaveProperty('suiteId');
  });

  it('sends no request for the steps without the line', async () => {
    const failures = await collect([{ id: 21, name: 'mobile', conclusion: 'failure' }], { 21: job(['Test', 'failure', `echo ${LINE}`]) });
    expect(failures!.map(({ setup }) => setup)).toEqual([undefined]);
    expect(jobReads()).toEqual([]);
  });

  it('gives no verdict in a suite with a cancelled job, and gives one in another suite', async () => {
    const failures = await collect(
      [{ id: 31, name: 'a', conclusion: 'failure' }, { id: 32, name: 'b', conclusion: 'cancelled' }, { id: 33, name: 'c', conclusion: 'failure', suite: 6 }],
      { 31: failed, 33: failed },
    );
    expect(failures!.map(({ name, setup }) => [name, setup?.suiteId])).toEqual([['a', undefined], ['c', 6]]);
  });
});

describe('rerunFailedJobsOnce', () => {
  beforeEach(() => { vi.useFakeTimers(); runGh.mockReset(); });
  afterEach(() => { vi.useRealTimers(); });
  const posts = () => runGh.mock.calls.filter(([args]) => (args as string[]).includes('POST')).length;
  const run = async (reads: Array<object | Error>, post: () => unknown = () => '{}') => {
    runGh.mockImplementation(async (args: string[]) => {
      if (args.includes('POST')) return post();
      const answer = reads.length > 1 ? reads.shift() : reads[0];
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const done = rerunFailedJobsOnce('o/r', 7);
    await vi.runAllTimersAsync();
    return done;
  };
  const finished = { run_attempt: 1, status: 'completed' };

  it('asks once for a finished first attempt', async () => {
    expect(await run([finished])).toBeNull();
    expect(posts()).toBe(1);
    expect(runGh.mock.calls.at(-1)![0]).toEqual(['api', '--method', 'POST', 'repos/o/r/actions/runs/7/rerun-failed-jobs']);
  });

  it('asks nothing when the second attempt exists', async () => {
    expect(await run([{ run_attempt: 2, status: 'in_progress' }])).toBeNull();
    expect(posts()).toBe(0);
  });

  it('asks no second time when the answer was lost but the run started', async () => {
    expect(await run([finished, { run_attempt: 2, status: 'queued' }], () => { throw new Error('socket hang up'); })).toBeNull();
    expect(posts()).toBe(1);
  });

  it('waits for a run that has not finished, and gets over a failed read', async () => {
    expect(await run([{ run_attempt: 1, status: 'in_progress' }, new Error('HTTP 502'), finished])).toBeNull();
    expect(posts()).toBe(1);
  });

  it('gives the reason after three refusals', async () => {
    expect(await run([finished], () => { throw new Error('HTTP 403: forbidden\nmore'); })).toBe('HTTP 403: forbidden');
    expect(posts()).toBe(3);
  });
});
