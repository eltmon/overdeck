/**
 * PAN-8304: the check `test` names each job that its time limit cut off. Made-up answers of GitHub, no real wait.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportCutOffJobs } from '../../../scripts/ci/cut-off-jobs.mjs';

const AT_LIMIT = [{ message: 'The job has exceeded the maximum execution time of 20m0s' }, { message: 'The operation was canceled.' }];
const NEWER_PUSH = [{ message: 'The operation was canceled.' }];
const PREFIX = '::error title=Cut off by its time limit::';

/** A job log as GitHub gives it out: a time before each line, colour codes around the marks. */
const playwrightLog = (total: number, passed: number, failed: number): string => [
  `Running ${total} tests using 2 workers`,
  ...Array.from({ length: passed }, (_, index) => `  \u001b[32m✓\u001b[39m  ${String(index + 1).padStart(3)} tests/a.spec.ts:1:1 › works (9ms)`),
  ...Array.from({ length: failed }, (_, index) => `  \u001b[31m✘\u001b[39m  ${passed + index + 1} tests/a.spec.ts:2:1 › breaks (9ms)`),
].map((line) => `2026-12-31T11:03:17.1886796Z ${line}`).join('\n');

interface Job { id: number; name: string; conclusion: string; annotations?: Array<{ message: string }>; logs?: Array<string | number> }

/** Answers like the API. `logs` holds one entry for each request: a text, or a status. */
function github(jobs: Job[], refused?: string) {
  return vi.fn(async (url: string) => {
    if (refused && url.includes(refused)) return new Response('', { status: 403 });
    if (url.includes('/actions/runs/7/attempts/1/jobs')) return Response.json({ jobs });
    const job = jobs.find(({ id }) => url.includes(`/${id}/`))!;
    if (url.endsWith('/annotations')) return Response.json(job.annotations ?? AT_LIMIT);
    const log = job.logs?.shift() ?? 404;
    return typeof log === 'string' ? new Response(log) : new Response('', { status: log });
  });
}

let folder: string;
let summary: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'pan-8304-'));
  summary = join(folder, 'summary.md');
  writeFileSync(summary, '');
});
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

async function report(fetch: ReturnType<typeof github>, results: Record<string, string> = { 'test-e2e-shard': 'cancelled' }) {
  const printed: string[] = [];
  const wait = vi.fn(async () => {});
  const env = {
    RESULTS: JSON.stringify(Object.fromEntries(Object.entries(results).map(([id, result]) => [id, { result }]))),
    GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1', GITHUB_STEP_SUMMARY: summary, GH_TOKEN: 'token',
  };
  await reportCutOffJobs({ env, fetch: fetch as unknown as typeof globalThis.fetch, wait, print: (line: string) => printed.push(line) });
  return { printed, wait, summary: readFileSync(summary, 'utf8') };
}

const part = (change: Partial<Job> = {}): Job => ({ id: 101, name: 'test-e2e-shard (3/4)', conclusion: 'cancelled', logs: [playwrightLog(347, 340, 0)], ...change });

describe('cut-off-jobs.mjs', () => {
  it('says how many tests had passed, in the log and in the summary of the run', async () => {
    const out = await report(github([part()]));
    const sentence = 'test-e2e-shard (3/4): cut off after 20 minutes, 340 of 347 tests had passed, no test had failed';
    expect(out.printed).toEqual([`${PREFIX}${sentence}`]);
    expect(out.summary).toBe(`${sentence}\n\n`);
  });

  it.each([[1, '1 test had failed'], [2, '2 tests had failed']])('counts %i failed tests', async (failed, end) => {
    const out = await report(github([part({ logs: [playwrightLog(10, 5, failed)] })]));
    expect(out.printed).toEqual([`${PREFIX}test-e2e-shard (3/4): cut off after 20 minutes, 5 of 10 tests had passed, ${end}`]);
  });

  it.each([['without a test total', 'RUN v4.0.0'], ['that never comes', 404]])('ends after the minutes with a log %s', async (_, log) => {
    const fetch = github([part({ id: 5, name: 'test-shard (2/4)', annotations: [{ message: 'The job has exceeded the maximum execution time of 1h5m0s' }], logs: [log, 404, 404, 404] })]);
    const out = await report(fetch, { 'test-shard': 'cancelled' });
    expect(out.printed).toEqual([`${PREFIX}test-shard (2/4): cut off after 65 minutes`]);
  });

  it('asks again for a log that GitHub does not give out yet', async () => {
    const out = await report(github([part({ logs: [404, 404, playwrightLog(3, 3, 0)] })]));
    expect(out.printed).toEqual([`${PREFIX}test-e2e-shard (3/4): cut off after 20 minutes, 3 of 3 tests had passed, no test had failed`]);
    expect(out.wait.mock.calls).toEqual([[10_000], [10_000]]);
  });

  it('says nothing about a job that a newer push cancelled, or that the check does not need', async () => {
    const out = await report(github([part({ annotations: NEWER_PUSH }), part({ id: 102, name: 'test-e2e-shard-other' }), part({ id: 103, conclusion: 'success' })]));
    expect(out.printed).toEqual([]);
    expect(out.summary).toBe('');
  });

  it('asks GitHub nothing when no needed job was cancelled', async () => {
    const fetch = github([part()]);
    await report(fetch, { 'test-e2e-shard': 'failure' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['/attempts/', '/annotations'])('gives no sentence and does not throw when GitHub refuses %s', async (refused) => {
    const out = await report(github([part()], refused));
    expect(out.printed).toEqual([expect.stringMatching(/^::warning::Could not read which job was cut off: .*HTTP 403$/)]);
    expect(out.summary).toBe('');
  });
});
