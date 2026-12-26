/**
 * PAN-7396: an hour of every timer that asks a host other than GitHub, with
 * the link down and in low-data mode. The clients are the real ones; only
 * `fetch`, `git` and the clock are fake.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureFreshRates } from '../../currency/exchange-rates.js';
import { gitLabCall } from '../../gitlab-quota/gate.js';
import { ensureLiteLlmPrices, resetLiteLlmPricesForTests } from '../../costs/litellm-prices.js';
import { fetchClaudeUsage } from '../../plan-usage/claude.js';
import { fetchCodexUsage } from '../../plan-usage/codex.js';
import type { JiraCredentials } from '../../tracker/jira-config.js';
import { JiraTracker } from '../../tracker/jira.js';
import { LinearTracker } from '../../tracker/linear.js';
import { RallyTracker } from '../../tracker/rally.js';
import { UpdateManager } from '../../update-manager.js';
import { FIRST_WAIT_MS, MAX_WAIT_MS, OPEN_AFTER, resetBreakersForTests } from '../breaker.js';
import { resetDataModeForTests, setDataModeState } from '../data-mode.js';
import { gitRemoteHost, resetGitNetworkForTests, throughGitDoor } from '../git-network.js';
import { resetNetworkCallsForTests } from '../network-call.js';

const HOUR = 60 * 60_000;
const TICK = 10_000;
const sent = new Map<string, number>();
let online = false;
let dir: string;

const count = (host: string) => sent.set(host, (sent.get(host) ?? 0) + 1);
const unreachable = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
const runGit = async () => {
  count(gitRemoteHost('git@git.example.com:a/b.git')!);
  throw Object.assign(new Error('Command failed'), { stderr: 'ssh: Could not resolve hostname git.example.com', code: 128 });
};

/** Every timer at once, as often as the busiest of them. */
async function tick(): Promise<void> {
  const read = (tracker: { getIssue: (id: string) => Effect.Effect<unknown, unknown> }, id: string) => Effect.runPromise(tracker.getIssue(id));
  const signal = new AbortController().signal;
  await Promise.allSettled([
    read(new LinearTracker('key'), 'MIN-1'),
    read(new RallyTracker({ apiKey: 'key' }), 'US1'),
    read(new JiraTracker({ projectKey: 'PROJ', credentials: { kind: 'token', site: 'https://example.atlassian.net', email: 'a@b.c', token: 't' } as JiraCredentials }), 'PROJ-1'),
    ensureLiteLlmPrices(Date.now(), { cachePath: join(dir, 'prices.json') }),
    ensureFreshRates({ cachePath: join(dir, 'rates.json') }),
    new UpdateManager({ currentVersion: '1.0.0', installMode: 'npm-global' }).check(),
    gitLabCall({ op: 'GET merge_requests', host: 'gitlab.com', fallbackCaller: 'issue-poller' }, () => fetch('https://gitlab.com/api/v4/projects/a%2Fb/merge_requests')),
    fetchClaudeUsage('t', signal),
    fetchCodexUsage('t', null, signal),
    throughGitDoor(dir, ['fetch', 'git@git.example.com:a/b.git', 'main'], runGit),
  ]);
}

beforeEach(() => {
  // File reads and git stay real, so only the clock is faked and each tick is awaited.
  vi.useFakeTimers({ toFake: ['Date'] });
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetDataModeForTests();
  resetGitNetworkForTests();
  resetLiteLlmPricesForTests();
  sent.clear();
  online = false;
  dir = mkdtempSync(join(tmpdir(), 'pan-7396-hosts-'));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    count(new URL(input instanceof Request ? input.url : String(input)).host);
    if (!online) throw unreachable();
    return new Response('{}', { status: 500 });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

async function anHour(): Promise<void> {
  const end = Date.now() + HOUR;
  while (Date.now() < end) {
    await tick();
    vi.setSystemTime(Date.now() + TICK);
  }
}

const HOSTS = [
  'api.linear.app', 'rally1.rallydev.com', 'example.atlassian.net', 'registry.npmjs.org', 'raw.githubusercontent.com',
  'api.anthropic.com', 'chatgpt.com', 'git.example.com', 'gitlab.com',
];

describe('an hour of background work', () => {
  it('asks each unreachable host a bounded number of times', async () => {
    await anHour();
    const most = OPEN_AFTER + Math.ceil(HOUR / (MAX_WAIT_MS - TICK)) + Math.ceil(MAX_WAIT_MS / FIRST_WAIT_MS);
    for (const host of HOSTS) expect(sent.get(host), host).toBeGreaterThan(0);
    for (const [host, requests] of sent) expect(requests, host).toBeLessThanOrEqual(most);
  }, 60_000);

  it('asks nobody in low-data mode', async () => {
    online = true;
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    await anHour();
    expect([...sent]).toEqual([]);
  }, 60_000);
});
