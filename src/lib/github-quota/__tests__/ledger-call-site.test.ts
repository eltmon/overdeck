/** PAN-7476: a ledger line names the functions that asked, also where a stack ends: at the cache of `getPrFacts` and at a time limit. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ exec: vi.fn(), throughApp: false }));
vi.mock('../../tracker-utils.js', async (original) => ({ ...(await original<object>()), resolveGitHubPullRequestRepo: () => ({ owner: 'o', repo: 'r' }) }));
vi.mock('../../github-pr-lookup.js', async (original) => ({
  ...(await original<object>()),
  lookupPullRequestForBranch: async () => {
    const { runGh } = await import('../run-gh.js');
    if (mocks.throughApp) await listPullRequestsForHead('o', 'r', 'b', 'open');
    await runGh(['pr', 'list'], { caller: 'pr-facts', exec: mocks.exec });
    return null;
  },
}));

vi.mock('../../github-app-installations.js', async (original) => ({ ...(await original<object>()), installationTokenForApiPath: async () => 'token' }));

import { Effect } from 'effect';
import { namesInStack } from '../../call-site.js';
import { GitHubTracker } from '../../tracker/github.js';
import { getPrFacts, resetPrFactsCache } from '../../cloister/pr-facts.js';
import { githubApi, listPullRequestsForHead } from '../../github-app.js';
import { withGitHubCaller } from '../caller-context.js';
import { flushLedgerWrites, queueLedgerEntry, readLedgerWindow, type LedgerEntryInput } from '../ledger.js';
import { runGh } from '../run-gh.js';

const LINE: LedgerEntryInput = { kind: 'call', caller: 'pr-facts', pool: 'user', bucket: 'rest', cost: 1, estimated: false, outcome: 'ok' };
const lines = async () => {
  await flushLedgerWrites();
  return readLedgerWindow(Date.now());
};

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ledger-call-site-'));
  vi.stubEnv('OVERDECK_HOME', home);
  mocks.exec.mockReset().mockResolvedValue({ stdout: '[]' });
  mocks.throughApp = false;
  resetPrFactsCache();
});
afterEach(async () => {
  await flushLedgerWrites();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

describe('the call site of a ledger line (PAN-7476)', () => {
  it('names each patrol, also when two ask at the same time', async () => {
    async function onePatrol() { await getPrFacts('PAN-1'); }
    async function otherPatrol() { await getPrFacts('PAN-2'); }
    await Promise.all([onePatrol(), otherPatrol()]);

    const sites = (await lines()).map(({ at }) => at ?? '');
    expect(sites.length).toBeGreaterThan(1);
    for (const site of sites) expect(site).toMatch(/^\w+<.*\breadPrFacts<getPrFacts<(?:onePatrol|otherPatrol)$/);
    expect(new Set(sites.map((site) => site.split('<').at(-1)))).toEqual(new Set(['onePatrol', 'otherPatrol']));
    expect(sites.join()).not.toMatch(/runGh|queueLedgerEntry/);
  });

  it('is there for a call that failed or was refused', async () => {
    async function askedInVain() { await runGh(['pr', 'view', '1'], { caller: 'pr-facts', exec: mocks.exec }); }
    mocks.exec.mockRejectedValueOnce(Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' }));
    await expect(askedInVain()).rejects.toThrow('gh failed');
    mocks.exec.mockRejectedValueOnce(Object.assign(new Error('gh failed'), { stderr: 'gh: API rate limit exceeded (HTTP 403)' }));
    await expect(askedInVain()).rejects.toThrow();
    expect((await lines()).map(({ outcome, at }) => [outcome, at])).toEqual([['error', 'askedInVain'], ['rate_limited', 'askedInVain']]);
  });

  it('names who asked the App, also inside getPrFacts and when GitHub refuses', async () => {
    const fetch = vi.fn(async () => new Response('[]', { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    async function listPatrol() { await listPullRequestsForHead('o', 'r', 'b', 'open'); }
    async function apiPatrol() { await withGitHubCaller('lifecycle', () => githubApi('/repos/o/r/issues/1')); }
    await listPatrol();
    await apiPatrol();
    fetch.mockResolvedValueOnce(new Response('no', { status: 404 }));
    await expect(apiPatrol()).rejects.toThrow('404');
    expect((await lines()).map(({ at }) => at)).toEqual([
      'githubApiWithToken<githubApi<listPullRequestsForHead<listPatrol',
      'githubApiWithToken<githubApi<apiPatrol',
      'githubApiWithToken<githubApi<apiPatrol',
    ]);

    // The longest way there is: the asker, at the far end, still has a place.
    mocks.throughApp = true;
    async function factsPatrol() { await getPrFacts('PAN-3'); }
    await factsPatrol();
    expect((await lines()).find(({ at }) => at?.includes('getPrFacts'))?.at).toMatch(/^githubApiWithToken<githubApi<listPullRequestsForHead<.*<readPrFacts<getPrFacts<factsPatrol$/);
  });

  it('knows its own functions in an installed Overdeck, and leaves out its dependencies', () => {
    const installed = '/home/me/.nvm/lib/node_modules/@overdeck/core';
    expect(namesInStack([
      'Error',
      `    at readIt$1 (file://${installed}/dist/dashboard/server.js:10:5)`,
      `    at runLoop (file://${installed}/node_modules/effect/dist/fiber.js:1:2)`,
      '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
      `    at async Patrol.tick (file://${installed}/dist/dashboard/deacon.js:20:7)`,
      '    at async Promise.all (index 0)',
      '    at async outer (/home/me/overdeck/src/lib/x.ts:3:4)',
      '    at async other (/home/me/overdeck/node_modules/vitest/dist/run.js:3:4)',
    ].join('\n'))).toEqual(['readIt', 'tick', 'outer']);
  });

  it('names who read a ticket through the tracker client, and which ticket (PAN-7747)', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ number: 42, title: 't', state: 'open', labels: [], html_url: 'u' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const tracker = new GitHubTracker('token', 'o', 'r');
    async function patrolOfTickets() { return Effect.runPromise(tracker.getIssue('#42')); }
    await patrolOfTickets();
    const [line] = await lines();
    expect(line).toMatchObject({ caller: 'tracker-client', about: 'issues: #42' });
    expect(line!.at!.split('<')).toContain('patrolOfTickets');
  });

  it('is left out when the stack has no name, and in a sample', async () => {
    await new Promise<void>((resolve) => { setTimeout(() => { queueLedgerEntry(LINE); resolve(); }, 0); });
    (function sampler() { queueLedgerEntry({ ...LINE, kind: 'sample' }); })();
    const written = await lines();
    expect(written).toHaveLength(2);
    for (const line of written) expect(line).not.toHaveProperty('at');
  });
});
