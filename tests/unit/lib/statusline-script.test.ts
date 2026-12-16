/**
 * PAN-6606 WI-1: statusline.sh makes zero usage-network requests. It renders
 * Claude Code's own stdin rate_limits first (zero preserved, absent sibling
 * left absent), and only with no usable stdin window reads the dashboard's
 * last successful cache at any age, labeling it `(stale)` past 900 seconds.
 * Runs the real script with bash and a stub curl/date; asserts behavior only.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../../../sync-sources/hooks/statusline.sh');
const SAMPLE = readFileSync(resolve(__dirname, '../../../src/lib/plan-usage/__tests__/fixtures/claude-oauth-usage.json'), 'utf8');
const ANSI = /\x1b\[[0-9;]*m/g;

// A fixed instant, far from any real-clock boundary, used wherever a test
// needs deterministic "now" (stale-boundary and countdown assertions). The
// stubbed `date` below only intercepts bare `date +%s`; `date -d ...` still
// delegates to the real binary so ISO parsing stays genuine.
const FAKE_NOW = 1_800_000_000;

let root: string;
let home: string;
let overdeckHome: string;
let tmp: string;
let stubBin: string;

function run(stdin: unknown, extraEnv: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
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
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', fail);
    child.on('close', (code) => done({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(stdin));
  });
}

const cacheDir = () => join(overdeckHome, 'cache', 'plan-usage');
const usageLine = (stdout: string) => stdout.replace(ANSI, '').split('\n')[2] ?? '';

function writeCache(content: string, mtimeEpoch: number): void {
  mkdirSync(cacheDir(), { recursive: true });
  const path = join(cacheDir(), 'claude-native.json');
  writeFileSync(path, content);
  utimesSync(path, mtimeEpoch, mtimeEpoch);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6606-statusline-'));
  home = join(root, 'home');
  overdeckHome = join(root, 'overdeck');
  tmp = join(root, 'tmp');
  stubBin = join(root, 'bin');
  for (const dir of [home, overdeckHome, tmp, stubBin, join(home, '.claude')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'test-token' } }));
  writeFileSync(join(stubBin, 'curl'), '#!/bin/bash\necho "$@" >> "$HOME/curl.log"\necho \'{}\'\n');
  chmodSync(join(stubBin, 'curl'), 0o755);
  // Only overrides bare `date +%s` when FAKE_NOW is set; `date -d ...` (ISO
  // parsing) and any unset-env call fall through to the real binary.
  writeFileSync(
    join(stubBin, 'date'),
    '#!/bin/bash\nif [ -n "${FAKE_NOW:-}" ] && [ "$#" -eq 1 ] && [ "$1" = "+%s" ]; then echo "$FAKE_NOW"; else exec /usr/bin/date "$@"; fi\n',
  );
  chmodSync(join(stubBin, 'date'), 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('statusline.sh local-only usage rendering (PAN-6606)', () => {
  it('renders stdin windows ahead of a stale cache without curl', async () => {
    writeCache(
      JSON.stringify({ five_hour: { utilization: 40, resets_at: '2026-12-09T00:00:00Z' }, seven_day: { utilization: 20, resets_at: '2026-12-14T00:00:00Z' } }),
      FAKE_NOW - 3600,
    );
    const { code, stdout } = await run(
      { rate_limits: { five_hour: { used_percentage: 61, resets_at: FAKE_NOW + 7200 }, seven_day: { used_percentage: 53, resets_at: FAKE_NOW + 36000 } } },
      { FAKE_NOW: String(FAKE_NOW) },
    );
    expect(code).toBe(0);
    const line = usageLine(stdout);
    expect(line).toContain('5h 61%');
    expect(line).toContain('(2h0m)');
    expect(line).toContain('7d 53%');
    expect(line).not.toContain('40%');
    expect(line).not.toContain('20%');
    expect(existsSync(join(home, 'curl.log'))).toBe(false);
    expect(existsSync(join(cacheDir(), 'statusline-fetch.json'))).toBe(false);
  });

  it('renders zero and omits an absent stdin sibling without resurrecting the cache', async () => {
    writeCache(JSON.stringify({ five_hour: { utilization: 40, resets_at: null }, seven_day: { utilization: 20, resets_at: null } }), FAKE_NOW - 60);
    const { code, stdout } = await run({ rate_limits: { seven_day: { used_percentage: 0, resets_at: null } } }, { FAKE_NOW: String(FAKE_NOW) });
    expect(code).toBe(0);
    const line = usageLine(stdout);
    expect(line).toContain('7d 0%');
    expect(line).not.toMatch(/5h/);
    expect(existsSync(join(home, 'curl.log'))).toBe(false);
  });

  it('renders routed stdin usage without writing a native live drop', async () => {
    const { code, stdout } = await run(
      { rate_limits: { five_hour: { used_percentage: 61, resets_at: 1783091462 } } },
      { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' },
    );
    expect(code).toBe(0);
    expect(usageLine(stdout)).toContain('5h 61%');
    expect(existsSync(join(cacheDir(), 'live', 'claude-statusline.json'))).toBe(false);
  });

  it('marks only a cache older than 900 seconds stale, in either supported format', async () => {
    writeCache(JSON.stringify({ five_hour: { utilization: 40, resets_at: '2026-12-09T00:00:00Z' } }), FAKE_NOW - 900);
    const atBoundary = await run({}, { FAKE_NOW: String(FAKE_NOW) });
    expect(atBoundary.code).toBe(0);
    expect(usageLine(atBoundary.stdout)).toContain('5h 40%');
    expect(usageLine(atBoundary.stdout)).not.toContain('(stale)');
    expect(usageLine(atBoundary.stdout)).toMatch(/\(\d+h?\d*m\)|\(now\)/); // ISO reset still renders a countdown

    writeCache(JSON.stringify({ five_hour: { utilization: 40, resets_at: '2026-12-09T00:00:00Z' } }), FAKE_NOW - 901);
    const pastBoundary = await run({}, { FAKE_NOW: String(FAKE_NOW) });
    expect(pastBoundary.code).toBe(0);
    expect(usageLine(pastBoundary.stdout)).toContain('5h 40%');
    expect(usageLine(pastBoundary.stdout)).toContain('(stale)');

    // limits[] array format, at an age far beyond any old TTL, still renders directly.
    writeCache(
      JSON.stringify({ limits: [{ kind: 'session', percent: 35, resets_at: '2026-12-09T10:00:00Z' }, { kind: 'weekly_all', percent: 15, resets_at: '2026-12-14T10:00:00Z' }] }),
      FAKE_NOW - 7200,
    );
    const limitsFormat = await run({}, { FAKE_NOW: String(FAKE_NOW) });
    expect(limitsFormat.code).toBe(0);
    const limitsLine = usageLine(limitsFormat.stdout);
    expect(limitsLine).toContain('5h 35%');
    expect(limitsLine).toContain('7d 15%');
    expect(limitsLine).toContain('(stale)');
  });

  it('produces no fabricated usage from missing, malformed or null cache data', async () => {
    mkdirSync(cacheDir(), { recursive: true });
    const path = join(cacheDir(), 'claude-native.json');
    writeFileSync(path, 'not valid json {{{');
    const malformed = await run({});
    expect(malformed.code).toBe(0);
    expect(usageLine(malformed.stdout)).toBe('');

    writeFileSync(path, JSON.stringify({ five_hour: null, seven_day: null }));
    const nullWindows = await run({});
    expect(nullWindows.code).toBe(0);
    expect(usageLine(nullWindows.stdout)).toBe('');

    writeFileSync(path, JSON.stringify({ five_hour: { utilization: 'not-a-number' } }));
    const nonNumeric = await run({});
    expect(nonNumeric.code).toBe(0);
    expect(usageLine(nonNumeric.stdout)).toBe('');

    rmSync(path);
    const absent = await run({});
    expect(absent.code).toBe(0);
    expect(usageLine(absent.stdout)).toBe('');
  });

  it('never requests usage across thirty concurrent renders, regardless of cache state', async () => {
    writeCache(SAMPLE, FAKE_NOW - 7200);
    const oldCache = await Promise.all(Array.from({ length: 30 }, () => run({}, { FAKE_NOW: String(FAKE_NOW) })));
    for (const { code, stdout } of oldCache) {
      expect(code).toBe(0);
      expect(usageLine(stdout)).toContain('7d 20%');
    }
    expect(existsSync(join(home, 'curl.log'))).toBe(false);
    expect(existsSync(join(cacheDir(), 'statusline-fetch.json'))).toBe(false);

    rmSync(join(cacheDir(), 'claude-native.json'));
    const noCache = await Promise.all(Array.from({ length: 30 }, () => run({})));
    for (const { code, stdout } of noCache) {
      expect(code).toBe(0);
      expect(usageLine(stdout)).toBe('');
    }
    expect(existsSync(join(home, 'curl.log'))).toBe(false);

    const obsoleteFallback = join(cacheDir(), 'statusline-fetch.json');
    writeFileSync(obsoleteFallback, '{"stale":"leftover"}');
    const before = statSync(obsoleteFallback);
    await Promise.all(Array.from({ length: 30 }, () => run({})));
    expect(existsSync(join(home, 'curl.log'))).toBe(false);
    expect(readFileSync(obsoleteFallback, 'utf8')).toBe('{"stale":"leftover"}');
    expect(statSync(obsoleteFallback).mtimeMs).toBe(before.mtimeMs);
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
    writeCache(SAMPLE, FAKE_NOW - 7200);
    const { code } = await run({}, { FAKE_NOW: String(FAKE_NOW) });
    expect(code).toBe(0);
    expect(readdirSync(tmp)).toEqual([]);
    expect(existsSync(legacy) ? statSync(legacy).mtimeMs : null).toBe(before);
  });

  it('never evaluates non-numeric usage, context or reset values as arithmetic or shell commands', async () => {
    mkdirSync(cacheDir(), { recursive: true });
    const marker = join(home, 'pwned');
    // A literal $HOME keeps the payload free of "." (the script strips decimals with ${x%.*}).
    const payload = (name: string) => `${name}[$(touch $HOME/pwned)]`;
    writeFileSync(join(cacheDir(), 'claude-native.json'), JSON.stringify({
      five_hour: { utilization: payload('x'), resets_at: null },
      seven_day: { utilization: payload('a'), resets_at: null },
    }));
    const { code } = await run({
      context_window: { used_percentage: payload('y') },
      cost: { total_lines_added: payload('z') },
      rate_limits: { five_hour: { used_percentage: 5, resets_at: '$(touch $HOME/pwned)' } },
    });
    expect(code).toBe(0);
    expect(existsSync(marker)).toBe(false);

    // A 13-digit reset is rejected (never treated as an epoch second) rather than overflowing.
    const { code: code2, stdout } = await run({ rate_limits: { five_hour: { used_percentage: 5, resets_at: 1234567890123 } } });
    expect(code2).toBe(0);
    expect(usageLine(stdout)).toContain('5h 5%');
    expect(usageLine(stdout)).not.toMatch(/\(/);
  });
});

describe('statusline.sh usage access off (PAN-6055 D-4)', () => {
  it('makes no request, writes no live drop and shows no plan usage with both valid stdin and cache present', async () => {
    writeCache(SAMPLE, FAKE_NOW - 60);
    writeFileSync(join(cacheDir(), 'claude-access-off'), '');
    const { code, stdout } = await run({ rate_limits: { five_hour: { used_percentage: 61, resets_at: 1783091462 } } }, { FAKE_NOW: String(FAKE_NOW) });
    expect(code).toBe(0);
    expect(existsSync(join(home, 'curl.log'))).toBe(false);
    expect(existsSync(join(cacheDir(), 'live'))).toBe(false);
    expect(existsSync(join(cacheDir(), 'statusline-fetch.json'))).toBe(false);
    expect(usageLine(stdout)).toBe('');
  });
});
