/**
 * PAN-8104: the advisory check of keyed delivery ends green whatever happens, never cancels a live run on
 * the same head, and never uses a toolchain with another hash.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { NOTICE } from '../../../benchmarks/blood/delivery/advisory-report.mjs';
import { BLOOD_ARCHIVE_SHA256, BLOOD_VERSION } from '../../../benchmarks/blood/delivery/explore.mjs';
import { SUBJECT_FILES } from '../../../benchmarks/blood/delivery/run.mjs';

const root = join(import.meta.dirname, '..', '..', '..');
interface Step { id: string; name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown>; 'continue-on-error'?: boolean; 'timeout-minutes'?: number }
interface Job { 'runs-on': string; 'timeout-minutes': number; 'continue-on-error'?: boolean; permissions?: unknown; steps: Step[] }
interface Workflow {
  on: { pull_request: { branches: string[]; paths: string[]; types?: string[] }; workflow_dispatch: null };
  concurrency: { group: string; 'cancel-in-progress': boolean }; permissions: Record<string, string>; env: Record<string, string>; jobs: Record<string, Job>;
}
const text = readFileSync(join(root, '.github/workflows/blood-delivery.yml'), 'utf8');
const workflow = parse(text) as Workflow;
const job = workflow.jobs['blood-delivery']!;
const step = (id: string) => job.steps.find((entry) => entry.id === id)!;

describe('when it runs', () => {
  it('starts by hand and on a pull request to main that touches the delivery code or the check', () => {
    expect(Object.keys(workflow.on).sort()).toEqual(['pull_request', 'workflow_dispatch']);
    expect(workflow.on.pull_request).toEqual({ branches: ['main'], paths: expect.any(Array) as string[] });
    const starts = (file: string) => workflow.on.pull_request.paths.some((glob) => matchesGlob(file, glob));
    const relevant = [...SUBJECT_FILES, 'benchmarks/blood/delivery/native/model.blood', 'benchmarks/blood/delivery/findings.mjs', 'tests/bench/blood-delivery-replay.slow.test.ts', '.github/workflows/blood-delivery.yml', '.bun-version'];
    expect(relevant.filter((file) => !starts(file))).toEqual([]);
    expect(['src/lib/tmux.ts', 'benchmarks/blood/search/run.mjs', 'package.json', '.github/workflows/ci.yml'].filter(starts)).toEqual([]);
  });
});

interface Run { action?: string; number?: number; id: number; attempt: number }
/** The concurrency group that GitHub gives a run. An expression compares loosely and reads a missing value as empty. */
function groupOf(group: string, { action, number, id, attempt }: Run): string {
  const github = { event: { action, number }, run_id: id, run_attempt: String(attempt) };
  const contains = (all: string, part?: string) => all.toLowerCase().includes((part ?? '').toLowerCase());
  return group.replace(/\$\{\{(.*?)\}\}/g, (_match, expression: string) => String((new Function('github', 'contains', `return ${expression}`) as (...args: unknown[]) => unknown)(github, contains) ?? ''));
}

/** What a group does wrong: it keeps the run of an old head, or lets a run on the current head be cancelled. */
function groupOffenses(group: string): string[] {
  const of = (run: Run) => groupOf(group, run);
  const live = of({ action: 'synchronize', number: 7, id: 101, attempt: 1 });
  const own: Record<string, Run> = {
    'a reopened pull request': { action: 'reopened', number: 7, id: 102, attempt: 1 },
    'a re-run': { action: 'synchronize', number: 7, id: 101, attempt: 2 },
    'a manual run': { id: 103, attempt: 1 },
    'another manual run': { id: 104, attempt: 1 },
    'another pull request': { action: 'synchronize', number: 8, id: 105, attempt: 1 },
  };
  const groups = Object.entries(own).map(([name, run]) => ({ name, group: of(run) }));
  return [
    ...(of({ action: 'opened', number: 7, id: 100, attempt: 1 }) === live ? [] : ['a new head does not cancel the run of the old one']),
    ...groups.filter((entry) => entry.group === live).map(({ name }) => `${name} shares the group of a live run`),
    ...groups.filter((entry, index) => groups.findIndex((other) => other.group === entry.group) !== index).map(({ name }) => `${name} shares the group of another run`),
  ];
}

describe('only a new head cancels a run', () => {
  it('gives every other run a group of its own', () => {
    expect(workflow.concurrency['cancel-in-progress']).toBe(true);
    expect(groupOffenses(workflow.concurrency.group)).toEqual([]);
  });

  it('refuses a group by pull request number alone, and a group for each run', () => {
    expect(groupOffenses('blood-delivery-${{ github.event.number }}')).toEqual(expect.arrayContaining(['a reopened pull request shares the group of a live run', 'a re-run shares the group of a live run', 'another manual run shares the group of another run']));
    expect(groupOffenses('blood-delivery-${{ github.run_id }}')).toContain('a new head does not cancel the run of the old one');
  });
});

/** What can end the job in another way than green. */
function endOffenses({ steps, 'timeout-minutes': limit, 'continue-on-error': onJob }: Job): string[] {
  const sum = steps.reduce((total, entry) => total + (entry['timeout-minutes'] ?? 0), 0);
  return [
    ...steps.filter((entry) => entry['continue-on-error'] !== true).map((entry) => `${entry.id} can fail the job`),
    ...steps.filter((entry) => !entry['timeout-minutes']).map((entry) => `${entry.id} has no time limit`),
    ...(sum + 5 > limit ? [`the steps may take ${sum} minutes, and the job ends after ${limit}`] : []),
    ...(onJob === undefined ? [] : ['continue-on-error on the job leaves a red row']),
  ];
}

describe('the job ends green', () => {
  it('whatever a step does', () => {
    expect(Object.keys(workflow.jobs)).toEqual(['blood-delivery']);
    expect(endOffenses(job)).toEqual([]);
  });

  it('and the test sees a step without either value, or too long a job', () => {
    const without = (key: keyof Step) => endOffenses({ ...job, steps: job.steps.map((entry) => (entry.id === 'cases' ? { ...entry, [key]: undefined } : entry)) });
    expect(without('continue-on-error')).toEqual(['cases can fail the job']);
    expect(without('timeout-minutes')).toEqual(['cases has no time limit']);
    expect(endOffenses({ ...job, 'timeout-minutes': 40 })).toEqual([expect.stringContaining('the job ends after 40')]);
  });

  it('says first that green is no verdict, in the header and when Node cannot run', async () => {
    const header = text.slice(0, text.indexOf('\non:')).split('\n').filter((line) => line.startsWith('#')).map((line) => line.slice(2)).join(' ');
    expect(header.startsWith(NOTICE)).toBe(true);
    const work = mkdtempSync(join(tmpdir(), 'pan-8104-'));
    try {
      const summary = join(work, 'summary');
      // An empty folder has no `node`, so the script takes its fallback.
      const { code, output } = await bash(step('report').run!, { PATH: work, GITHUB_STEP_SUMMARY: summary, RUNNER_TEMP: work }, work);
      expect(code).toBe(0);
      expect(readFileSync(summary, 'utf8').split('\n')).toEqual([NOTICE, '', expect.stringMatching(/^Inconclusive: the setup failed/), '']);
      expect(output).toContain('::warning title=Blood delivery::Inconclusive');
    } finally { rmSync(work, { recursive: true, force: true }); }
  });
});

describe('what it may do', () => {
  it('runs on the pinned image, reads the contents only and holds no secret', () => {
    expect([job['runs-on'], workflow.permissions, job.permissions]).toEqual(['ubuntu-24.04', { contents: 'read' }, undefined]);
    expect(step('checkout').with).toEqual({ 'persist-credentials': false });
    expect(text).not.toMatch(/secrets\.|github\.token|GITHUB_TOKEN|pull_request_target/);
  });

  it('replays the cases before it needs the toolchain, and always reports', () => {
    const ids = job.steps.map((entry) => entry.id);
    expect(ids).toEqual(['checkout', 'node', 'bun', 'install', 'cache', 'network', 'home', 'build', 'cases', 'selfcheck', 'toolchain', 'explore', 'report', 'artifact']);
    expect([step('report').if, step('artifact').if]).toEqual(['always()', 'always()']);
    expect(step('report').env!.STEPS).toBe('${{ toJSON(steps) }}');
  });

  it('caches the pinned archive only, and uploads the report only', () => {
    expect([workflow.env.BLOOD_VERSION, workflow.env.BLOOD_SHA256]).toEqual([BLOOD_VERSION, BLOOD_ARCHIVE_SHA256]);
    const { path, key } = step('cache').with as { path: string; key: string };
    expect(path).toBe(`\${{ runner.temp }}/blood/blood-${BLOOD_VERSION}-linux-x86_64.tar.gz`);
    expect(key).toBe('blood-${{ env.BLOOD_VERSION }}-${{ env.BLOOD_SHA256 }}');
    expect([step('toolchain').env!.BLOOD_ARCHIVE, step('explore').env!.BLOOD_ARCHIVE]).toEqual([path, path]);
    expect(step('toolchain').env!.BLOOD_URL).toContain(`/v${BLOOD_VERSION}/blood-${BLOOD_VERSION}-linux-x86_64.tar.gz`);
    expect(step('artifact').with).toMatchObject({ path: '${{ runner.temp }}/advisory/report.json', 'retention-days': 14 });
  });
});

/** Runs a script as GitHub does. Not spawnSync: the server lives in this process. */
function bash(script: string, env: Record<string, string>, cwd: string): Promise<{ code: number | null; output: string }> {
  return new Promise((done) => {
    const child = spawn('/bin/bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { cwd, env: { PATH: process.env.PATH!, HOME: cwd, ...env } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output += String(data); });
    child.on('close', (code) => done({ code, output }));
  });
}

describe('the toolchain step', () => {
  let work: string;
  let archive: string;
  let server: Server;
  let requests: number;
  let answer: { status: number; body: string };
  beforeEach(async () => {
    work = mkdtempSync(join(tmpdir(), 'pan-8104-'));
    archive = join(work, 'blood', 'blood.tar.gz');
    requests = 0;
    answer = { status: 200, body: 'good' };
    server = createServer((_request, response) => { requests += 1; response.writeHead(answer.status).end(answer.body); });
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  });
  afterEach(async () => {
    await new Promise<void>((done) => { server.close(() => done()); });
    rmSync(work, { recursive: true, force: true });
  });

  const get = () => bash(step('toolchain').run!, {
    BLOOD_ARCHIVE: archive, BLOOD_SHA256: createHash('sha256').update('good').digest('hex'), BLOOD_RETRY_DELAY: '1',
    BLOOD_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/blood.tar.gz`,
  }, work);
  const cache = (content: string) => { mkdirSync(dirname(archive), { recursive: true }); writeFileSync(archive, content); };

  it('downloads the archive and checks it', async () => {
    const { code, output } = await get();
    expect(code, output).toBe(0);
    expect([readFileSync(archive, 'utf8'), requests]).toEqual(['good', 1]);
  });

  it('downloads nothing when the cache has it', async () => {
    cache('good');
    expect((await get()).code).toBe(0);
    expect(requests).toBe(0);
  });

  it('replaces a cached archive with another hash', async () => {
    cache('bad');
    expect((await get()).code).toBe(0);
    expect([readFileSync(archive, 'utf8'), requests]).toEqual(['good', 1]);
  });

  it.each([['downloaded', false], ['cached', true]])('deletes a %s archive with another hash and fails', async (_name, cached) => {
    if (cached) cache('bad');
    answer = { status: 200, body: 'bad' };
    expect((await get()).code).not.toBe(0);
    expect(existsSync(archive)).toBe(false);
  });

  it('fails without a file when the download fails twice', async () => {
    answer = { status: 503, body: 'later' };
    expect((await get()).code).not.toBe(0);
    expect([existsSync(archive), requests]).toEqual([false, 2]);
  });
});
