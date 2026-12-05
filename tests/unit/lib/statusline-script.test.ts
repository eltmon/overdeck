/**
 * PAN-6054 WI-10: statusline.sh reads the dashboard's claude-native.json
 * instead of polling Anthropic, drops Claude Code's own rate_limits for the
 * dashboard, and writes nothing under /tmp. Runs the real script with bash
 * and a stub curl; asserts behaviour only.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../../../sync-sources/hooks/statusline.sh');
const SAMPLE = readFileSync(resolve(__dirname, '../../../src/lib/plan-usage/__tests__/fixtures/claude-oauth-usage.json'), 'utf8');
const ANSI = /\x1b\[[0-9;]*m/g;

let root: string;
let home: string;
let overdeckHome: string;
let tmp: string;
let stubBin: string;

function run(stdin: unknown, extraEnv: Record<string, string> = {}): Promise<{ code: number | null; stdout: string }> {
  const env: Record<string, string> = {
    HOME: home,
    OVERDECK_HOME: overdeckHome,
    TMPDIR: tmp,
    PATH: `${stubBin}:/usr/local/bin:/usr/bin:/bin`,
    ...extraEnv,
  };
  return new Promise((done, fail) => {
    const child = spawn('bash', [SCRIPT], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.on('error', fail);
    child.on('close', (code) => done({ code, stdout }));
    child.stdin.end(JSON.stringify(stdin));
  });
}

const cacheDir = () => join(overdeckHome, 'cache', 'plan-usage');

function writeServerCache(ageSeconds: number): void {
  mkdirSync(cacheDir(), { recursive: true });
  const path = join(cacheDir(), 'claude-native.json');
  writeFileSync(path, SAMPLE);
  const at = Date.now() / 1000 - ageSeconds;
  utimesSync(path, at, at);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6054-statusline-'));
  home = join(root, 'home');
  overdeckHome = join(root, 'overdeck');
  tmp = join(root, 'tmp');
  stubBin = join(root, 'bin');
  for (const dir of [home, overdeckHome, tmp, stubBin, join(home, '.claude')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'test-token' } }));
  writeFileSync(join(stubBin, 'curl'), '#!/bin/bash\necho "$@" >> "$HOME/curl.log"\necho \'{}\'\n');
  chmodSync(join(stubBin, 'curl'), 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('statusline.sh plan usage (PAN-6054)', () => {
  it('reads a fresh claude-native.json without calling curl', async () => {
    writeServerCache(0);
    const { code, stdout } = await run({});
    expect(code).toBe(0);
    const lines = stdout.replace(ANSI, '').split('\n');
    expect(lines[2]).toContain('7d 20%');
    expect(existsSync(join(home, 'curl.log'))).toBe(false);
  });

  it('falls back to its own fetch when the server copy is 10 minutes old', async () => {
    writeServerCache(600);
    const { code } = await run({});
    expect(code).toBe(0);
    expect(readFileSync(join(home, 'curl.log'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(existsSync(join(cacheDir(), 'statusline-fetch.json'))).toBe(true);
  });

  it('keeps the token off the curl command line', async () => {
    writeServerCache(600);
    await run({});
    const args = readFileSync(join(home, 'curl.log'), 'utf8');
    expect(args).toContain('-H @-');
    expect(args).not.toContain('test-token');
  });

  it('trusts the server copy for as long as claude-native.ttl says', async () => {
    writeServerCache(600);
    writeFileSync(join(cacheDir(), 'claude-native.ttl'), '960\n');
    const { code, stdout } = await run({});
    expect(code).toBe(0);
    expect(stdout.replace(ANSI, '').split('\n')[2]).toContain('7d 20%');
    expect(existsSync(join(home, 'curl.log'))).toBe(false);
  });

  it('never evaluates non-numeric usage or context values as arithmetic', async () => {
    mkdirSync(cacheDir(), { recursive: true });
    const marker = join(home, 'pwned');
    // A literal $HOME keeps the payload free of "." (the script strips decimals with ${x%.*}).
    const payload = (name: string) => `${name}[$(touch $HOME/pwned)]`;
    writeFileSync(join(cacheDir(), 'claude-native.json'), JSON.stringify({
      five_hour: { utilization: payload('x'), resets_at: null },
      seven_day: { utilization: payload('a'), resets_at: null },
    }));
    const { code } = await run({ context_window: { used_percentage: payload('y') }, cost: { total_lines_added: payload('z') } });
    expect(code).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it('writes the stdin rate_limits as a live drop for a direct login', async () => {
    const { code } = await run({ rate_limits: { five_hour: { used_percentage: 61, resets_at: 1783091462 } } });
    expect(code).toBe(0);
    const drop = JSON.parse(readFileSync(join(cacheDir(), 'live', 'claude-statusline.json'), 'utf8')) as { five_hour: { used_percentage: number } };
    expect(drop.five_hour.used_percentage).toBe(61);
  });

  it('writes no live drop when ANTHROPIC_BASE_URL routes the session elsewhere', async () => {
    const { code } = await run(
      { rate_limits: { five_hour: { used_percentage: 61, resets_at: 1783091462 } } },
      { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' },
    );
    expect(code).toBe(0);
    expect(existsSync(join(cacheDir(), 'live', 'claude-statusline.json'))).toBe(false);
  });

  it('writes nothing under TMPDIR or the old /tmp cache path', async () => {
    const legacy = `/tmp/.claude-usage-cache-${userInfo().uid}`;
    const before = existsSync(legacy) ? statSync(legacy).mtimeMs : null;
    writeServerCache(600);
    const { code } = await run({});
    expect(code).toBe(0);
    expect(readdirSync(tmp)).toEqual([]);
    expect(existsSync(legacy) ? statSync(legacy).mtimeMs : null).toBe(before);
  });
});

describe('statusline.sh usage access off (PAN-6055 D-4)', () => {
  it('makes no request, writes no live drop and shows no plan usage while the marker exists', async () => {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(join(cacheDir(), 'claude-access-off'), '');
    const { code, stdout } = await run({ rate_limits: { five_hour: { used_percentage: 61, resets_at: 1783091462 } } });
    expect(code).toBe(0);
    expect(existsSync(join(home, 'curl.log'))).toBe(false);
    expect(existsSync(join(cacheDir(), 'live'))).toBe(false);
    expect(existsSync(join(cacheDir(), 'statusline-fetch.json'))).toBe(false);
    expect(stdout.replace(ANSI, '')).not.toMatch(/7d \d/);
  });
});
