/**
 * PAN-6230 FR-2 (W21): `pan project rename-key` prints one line per step,
 * exits 1 on a refusal, and on a failure after the first step names what is
 * left and asks for a re-run, which finishes only the remaining steps.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dashboardAnswersHealth, projectRenameKeyCommand } from '../../../src/cli/commands/project-rename-key.js';
import { renameProjectKey, type RenameProjectKeyResult } from '../../../src/lib/projects/rename-key/index.js';
import { registryRewrite } from '../../../src/lib/projects/rename-key/registry.js';
import type { RenameKeyStep } from '../../../src/lib/projects/rename-key/types.js';

let home: string;
let out: string[];
let err: string[];

function plan(over: Partial<RenameProjectKeyResult['plan']> = {}): RenameProjectKeyResult['plan'] {
  return {
    ctx: { oldKey: 'old-key', newKey: 'new-key', overdeckHome: '/h', resume: false },
    rows: [{ step: 'overdeck.db + projects.yaml', count: 3 }, { step: 'memory home', count: 2, detail: 'merge' }],
    refusals: [],
    ...over,
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-rename-key-cli-'));
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(args.map(String).join(' ')); });
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(home, { recursive: true, force: true });
});

const plain = (lines: string[]) => lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ''));

describe('pan project rename-key (PAN-6230 W21)', () => {
  it('--dry-run prints one would-move line per step with its count and passes dryRun through', async () => {
    const rename = vi.fn(async () => ({ plan: plan(), applied: false, completed: [] }));
    await projectRenameKeyCommand('old-key', 'new-key', { dryRun: true }, rename);
    expect(rename).toHaveBeenCalledWith('old-key', 'new-key', expect.objectContaining({ dryRun: true }));
    expect(plain(out)).toEqual([
      'would move overdeck.db + projects.yaml: 3',
      'would move memory home: 2 (merge)',
      'Dry run: nothing was changed.',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('--dry-run prints each stale-lock note under its row, and --json keeps the notes (PAN-6290)', async () => {
    const notes = ['stale lock: PAN-2897.lock (pid 3908537 not running, acquired 2026-07-19)'];
    const rows = [{ step: 'record-lock directory', count: 1, notes }];
    const rename = vi.fn(async () => ({ plan: plan({ rows }), applied: false, completed: [] }));
    await projectRenameKeyCommand('old-key', 'new-key', { dryRun: true }, rename);
    expect(plain(out)).toEqual([
      'would move record-lock directory: 1',
      '  stale lock: PAN-2897.lock (pid 3908537 not running, acquired 2026-07-19)',
      'Dry run: nothing was changed.',
    ]);

    out.length = 0;
    await projectRenameKeyCommand('old-key', 'new-key', { dryRun: true, json: true }, rename);
    expect(JSON.parse(out.join('\n')).plan.rows[0].notes).toEqual(notes);
  });

  it('prints a refusal and exits 1', async () => {
    const rename = vi.fn(async () => ({ plan: plan({ refusals: ['state/<key>: /h/state/new-key already exists'] }), applied: false, completed: [] }));
    await projectRenameKeyCommand('old-key', 'new-key', {}, rename);
    expect(plain(err)).toContain('refused: state/<key>: /h/state/new-key already exists');
    expect(process.exitCode).toBe(1);
  });

  it('prints a thrown planning refusal and exits 1', async () => {
    const { ProjectKeyRenameError } = await import('../../../src/lib/projects/rename-key/types.js');
    const rename = vi.fn(async () => { throw new ProjectKeyRenameError('dashboard-running', 'the dashboard is running: stop it with `pan down`'); });
    await projectRenameKeyCommand('old-key', 'new-key', {}, rename);
    expect(plain(err).join('\n')).toContain('pan down');
    expect(process.exitCode).toBe(1);
  });

  it('after a failure past the first step, names the remaining steps and a re-run finishes only them', async () => {
    writeFileSync(join(home, 'projects.yaml'), 'projects:\n  old-key:\n    name: overdeck\n    path: /p\n', 'utf-8');
    const applied: string[] = [];
    let failOnce = true;
    const steps: RenameKeyStep[] = [
      // The real registry rewrite, so the re-run sees resume mode.
      { name: 'registry', preflight: async () => ({ step: 'registry', count: 1 }), apply: async (ctx) => {
        const before = readFileSync(join(home, 'projects.yaml'), 'utf-8');
        await registryRewrite(ctx).write();
        // Idempotent: a re-run leaves the renamed registry untouched.
        if (readFileSync(join(home, 'projects.yaml'), 'utf-8') !== before) applied.push('registry');
      } },
      { name: 'memory', preflight: async () => ({ step: 'memory', count: 1 }), apply: async () => { if (failOnce) { failOnce = false; throw new Error('disk busy'); } applied.push('memory'); } },
      { name: 'files', preflight: async () => ({ step: 'files', count: 1 }), apply: async () => { applied.push('files'); } },
    ];
    const run = (_old: string, _new: string, opts: { dryRun: boolean }) =>
      renameProjectKey('old-key', 'new-key', { dryRun: opts.dryRun, overdeckHome: home, steps, dashboardAnswers: async () => false });

    await projectRenameKeyCommand('old-key', 'new-key', {}, run);
    expect(process.exitCode).toBe(1);
    expect(plain(err)).toContain('Still to run: memory, files');
    expect(plain(err).join('\n')).toContain('Re-run `pan project rename-key old-key new-key`');
    expect(applied).toEqual(['registry']);
    expect(readFileSync(join(home, 'projects.yaml'), 'utf-8')).toContain('new-key:');

    process.exitCode = undefined;
    out = [];
    await projectRenameKeyCommand('old-key', 'new-key', {}, run);
    expect(process.exitCode).toBeUndefined();
    expect(applied).toEqual(['registry', 'memory', 'files']);
    expect(plain(out)).toContain('✓ Renamed project key: old-key → new-key');
    expect(plain(out)).toContain('Resumed an earlier run.');
  });
});

describe('dashboardAnswersHealth (PAN-6230 NFR-3)', () => {
  const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });

  it('counts any health answer as running, except a gateway reporting its upstream down', async () => {
    await expect(dashboardAnswersHealth(async () => new Response('{}', { status: 200 }))).resolves.toBe(true);
    await expect(dashboardAnswersHealth(async () => new Response('', { status: 401 }))).resolves.toBe(true);
    await expect(dashboardAnswersHealth(async () => new Response('', { status: 502 }))).resolves.toBe(false);
    await expect(dashboardAnswersHealth(async () => new Response('', { status: 504 }))).resolves.toBe(false);
  });

  it('treats a connection that was never made as stopped', async () => {
    await expect(dashboardAnswersHealth(async () => { throw refused(); })).resolves.toBe(false);
  });

  it('refuses when it cannot tell (a timeout), naming pan down', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    await expect(dashboardAnswersHealth(async () => { throw timeout; })).rejects.toMatchObject({ reason: 'dashboard-running' });
    await expect(dashboardAnswersHealth(async () => { throw timeout; })).rejects.toThrow('pan down');
  });
});
