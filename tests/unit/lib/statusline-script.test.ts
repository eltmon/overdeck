/**
 * PAN-6606 WI-1: the status line makes no request for usage. It renders Claude Code's own stdin
 * rate_limits first (zero preserved, absent sibling left absent), and only with no usable stdin
 * window reads the dashboard's last successful cache at any age, labeling it `(stale)` past 900
 * seconds. The whole text, as the bash script before PAN-8130 printed it, is recorded in
 * tests/fixtures/hooks/statusline-*.json.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { renderStatusline } from '../../../sync-sources/hooks/statusline.js';

const SAMPLE = readFileSync(resolve(__dirname, '../../../src/lib/plan-usage/__tests__/fixtures/claude-oauth-usage.json'), 'utf8');
const ANSI = /\x1b\[[0-9;]*m/g;
const NOW = 1_800_000_000;

let overdeckHome: string;

const render = (input: unknown, env: Record<string, string> = {}): string => renderStatusline(input, { OVERDECK_HOME: overdeckHome, ...env }, NOW).replace(ANSI, '');
const usageLine = (text: string): string => text.split('\n')[2] ?? '';
const cacheDir = () => join(overdeckHome, 'cache', 'plan-usage');
const dropPath = () => join(cacheDir(), 'live', 'claude-statusline.json');

function writeCache(content: string, age = 0): void {
  mkdirSync(cacheDir(), { recursive: true });
  const path = join(cacheDir(), 'claude-native.json');
  writeFileSync(path, content);
  utimesSync(path, NOW - age, NOW - age);
}

beforeEach(() => {
  overdeckHome = mkdtempSync(join(tmpdir(), 'pan-6606-statusline-'));
});

afterEach(() => {
  rmSync(overdeckHome, { recursive: true, force: true });
});

describe('the usage limits (PAN-6606)', () => {
  it('come from stdin ahead of a stale cache', () => {
    writeCache(JSON.stringify({ five_hour: { utilization: 40 }, seven_day: { utilization: 20 } }), 3600);
    const text = render({ rate_limits: { five_hour: { used_percentage: 61, resets_at: NOW + 7200 }, seven_day: { used_percentage: 53, resets_at: NOW + 36000 } } });
    expect(usageLine(text)).toBe('5h 61% (2h0m)  7d 53% (10h0m)');
  });

  it('show zero, and leave out an absent sibling instead of taking it from the cache', () => {
    writeCache(JSON.stringify({ five_hour: { utilization: 40 }, seven_day: { utilization: 20 } }), 60);
    expect(usageLine(render({ rate_limits: { seven_day: { used_percentage: 0, resets_at: null } } }))).toBe('7d 0%');
  });

  it('are marked stale only when the cache is older than 900 seconds, in either format', () => {
    const resetsAt = new Date((NOW + 5400) * 1000).toISOString();
    const fiveHour = JSON.stringify({ five_hour: { utilization: 40, resets_at: resetsAt } });
    writeCache(fiveHour, 900);
    expect(usageLine(render({}))).toBe('5h 40% (1h30m)');
    writeCache(fiveHour, 901);
    expect(usageLine(render({}))).toBe('5h 40% (1h30m) (stale)');
    writeCache(JSON.stringify({ limits: [{ kind: 'session', percent: 35, resets_at: resetsAt }, { kind: 'weekly_all', percent: 15 }] }), 7200);
    expect(usageLine(render({}))).toBe('5h 35% (1h30m)  7d 15% (stale)');
    writeCache(SAMPLE, 7200);
    expect(usageLine(render({}))).toContain('7d 20%');
  });

  it.each(['not valid json {{{', '{"five_hour":null,"seven_day":null}', '{"five_hour":{"utilization":"not-a-number"}}', '{"five_hour":{"utilization":-1}}', '[]'])(
    'have no line for the cache %s',
    (cache) => {
      expect(usageLine(render({}))).toBe('');
      writeCache(cache);
      expect(usageLine(render({}))).toBe('');
    },
  );

  it('have no time for a reset that is none', () => {
    for (const resets_at of [1234567890123, '1234567890123', 'soon', '', null, {}]) {
      expect(usageLine(render({ rate_limits: { five_hour: { used_percentage: 5, resets_at } } }))).toBe('5h 5%');
    }
  });
});

describe('the live drop for the dashboard (PAN-6054)', () => {
  const input = (used_percentage: number) => ({ rate_limits: { five_hour: { used_percentage, resets_at: 1783091462 } } });

  it('holds the rate_limits of stdin, at most every 15 seconds, and leaves no other file', () => {
    render(input(61));
    utimesSync(dropPath(), NOW - 14, NOW - 14);
    render(input(62));
    expect(JSON.parse(readFileSync(dropPath(), 'utf8'))).toEqual(input(61).rate_limits);
    utimesSync(dropPath(), NOW - 15, NOW - 15);
    render(input(63));
    expect(JSON.parse(readFileSync(dropPath(), 'utf8'))).toEqual(input(63).rate_limits);
    expect(readdirSync(join(cacheDir(), 'live'))).toEqual(['claude-statusline.json']);
  });

  it('is not written for a session behind a gateway, whose usage still shows', () => {
    expect(usageLine(render(input(61), { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' }))).toContain('5h 61%');
    expect(existsSync(dropPath())).toBe(false);
  });

  it('is not written while the usage access is off, and no usage shows (PAN-6055 D-4)', () => {
    writeCache(SAMPLE, 60);
    writeFileSync(join(cacheDir(), 'claude-access-off'), '');
    expect(usageLine(render(input(61)))).toBe('');
    expect(existsSync(dropPath())).toBe(false);
  });
});

it('the context of an agent is stored for the dashboard: the first and the last one', () => {
  const env = { OVERDECK_AGENT_ID: 'agent-pan-1' };
  const file = (name: string) => join(overdeckHome, 'agents', 'agent-pan-1', name);
  render({ context_window: { used_percentage: 5 } }, env);
  expect(existsSync(join(overdeckHome, 'agents'))).toBe(false);

  mkdirSync(join(overdeckHome, 'agents', 'agent-pan-1'), { recursive: true });
  render({ context_window: { used_percentage: 12.4 } }, env);
  render({ context_window: { used_percentage: 40 } }, env);
  expect([readFileSync(file('initial-context-pct'), 'utf8'), readFileSync(file('context-pct'), 'utf8')]).toEqual(['12', '40']);
});
