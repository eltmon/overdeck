/** PAN-8132: a project can sign Claude Code in, so its folder, settings and secrets count. */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const projectLaunchEnv = vi.hoisted(() => vi.fn(async (): Promise<Record<string, string>> => ({})));
vi.mock('../../projects/launch-env.js', () => ({ projectLaunchEnv }));

import { readClaudeStatus } from '../sign-in-status.js';

let root: string;
let program: string;
let calls: string;

/** Prints what it sees and ends with 1, as Claude Code does without a sign-in. */
const PROGRAM = `#!${process.execPath}
const { appendFileSync } = require('node:fs');
appendFileSync(CALLS, 'x');
const { ANTHROPIC_AUTH_TOKEN: token, CLAUDE_CODE_OAUTH_TOKEN: oauth, PROBE_OTHER: other } = process.env;
console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), token, oauth, other }));
process.exit(1);
`;

function settings(dir: string, file: string, env: Record<string, unknown>): void {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', file), JSON.stringify({ env }));
}
function folder(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}
const ask = async (cwd: string, issueId?: string) => JSON.parse(await readClaudeStatus(program, { cwd, issueId })) as Record<string, unknown>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sign-in-status-'));
  calls = join(root, 'calls');
  program = join(root, 'claude.cjs');
  writeFileSync(program, PROGRAM.replace('CALLS', JSON.stringify(calls)));
  chmodSync(program, 0o755);
  for (const name of ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'PROBE_OTHER']) vi.stubEnv(name, undefined);
  projectLaunchEnv.mockReset().mockResolvedValue({});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('readClaudeStatus', () => {
  it('asks in the folder, and gives the answer of a program that ends with 1', async () => {
    const cwd = folder('plain');
    expect(await ask(cwd)).toEqual({ args: ['auth', 'status'], cwd });
  });

  it('passes a token in the settings of the project along, and no other variable of the repository', async () => {
    const cwd = folder('token');
    settings(cwd, 'settings.json', { ANTHROPIC_AUTH_TOKEN: 'shared', PROBE_OTHER: 'no', CLAUDE_CODE_OAUTH_TOKEN: 5 });
    expect(await ask(cwd)).toEqual({ args: ['auth', 'status'], cwd, token: 'shared' });
  });

  it('lets the local settings win, and reads those of the main checkout for a folder in it', async () => {
    const repo = folder('repo');
    execFileSync('git', ['init', '-q', repo]);
    settings(repo, 'settings.json', { CLAUDE_CODE_OAUTH_TOKEN: 'not read from a folder below' });
    settings(repo, 'settings.local.json', { ANTHROPIC_AUTH_TOKEN: 'main checkout' });
    const inner = folder('repo/inner');
    expect(await ask(inner)).toMatchObject({ token: 'main checkout' });
    expect(await ask(inner)).not.toHaveProperty('oauth');

    const own = folder('repo/own');
    settings(own, 'settings.json', { ANTHROPIC_AUTH_TOKEN: 'shared' });
    settings(own, 'settings.local.json', { ANTHROPIC_AUTH_TOKEN: 'local' });
    expect(await ask(own)).toMatchObject({ token: 'local' });
  });

  it('passes the secrets of the launch project along', async () => {
    projectLaunchEnv.mockResolvedValue({ CLAUDE_CODE_OAUTH_TOKEN: 'from the secrets file' });
    const cwd = folder('secrets');
    expect(await ask(cwd, 'PAN-1')).toMatchObject({ oauth: 'from the secrets file' });
    expect(projectLaunchEnv).toHaveBeenCalledWith({ cwd, issueId: 'PAN-1' });
  });

  it('shares one answer per folder for 15 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const [one, two] = [folder('one'), folder('two')];
    await Promise.all([ask(one), ask(one), ask(two)]);
    vi.setSystemTime(Date.now() + 14_000);
    await ask(one);
    expect(readFileSync(calls, 'utf8')).toBe('xx');
    vi.setSystemTime(Date.now() + 1_000);
    await ask(one);
    expect(readFileSync(calls, 'utf8')).toBe('xxx');
  });

  it('rejects when the program does not start', async () => {
    await expect(readClaudeStatus(join(root, 'missing'), { cwd: root })).rejects.toThrow();
  });
});
