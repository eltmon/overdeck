/** PAN-7625: a merge that meets a burst pause of GitHub. The loop, the App calls and the door are real; GitHub is made up. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { passTime } from '../../../tests/helpers/pass-time.js';

vi.mock('../github-app-installations.js', async (original) => ({
  ...(await original<object>()), appCoversRepo: async () => true, installationTokenForApiPath: async () => 'token', getRepoInstallationToken: async () => 'token',
}));

const { getForgeAdapter } = await import('../forge.js');
const { passingReason } = await import('../cloister/merge-refusal.js');
const { postReviewVerdict } = await import('../cloister/pr-review-verdict.js');
const { isTransientForgeError } = await import('../forge-transient.js');
const { resetBurstPauseForTests } = await import('../github-quota/burst-pause.js');
const { withGitHubCaller } = await import('../github-quota/caller-context.js');
const { burstPauseNotice, recordGitHubRefusal } = await import('../github-quota/pause-gate.js');
const { resetWriteTurnsForTests } = await import('../github-quota/write-turn.js');
const { resetNetworkCallsForTests } = await import('../network/network-call.js');

let home: string;
let from: number;
/** What GitHub was asked, and when. */
let asked: Array<[string, number]>;
let pull: Record<string, unknown>;
/** The answers to the merge requests, one after the other; the last one stays. */
let merges: Array<() => Response>;

/** Without `seconds`, GitHub names no time, and Overdeck guesses. */
const refused = (seconds?: number) => () => new Response(JSON.stringify({ message: 'You have exceeded a secondary rate limit' }), { status: 403, headers: seconds === undefined ? {} : { 'retry-after': String(seconds) } });
const guess = () => recordGitHubRefusal({ pool: 'app', bucket: 'rest', caller: 'other', refusal: { kind: 'secondary', family: 'core' } });
const merged = () => Response.json({ merged: true });
const merge = () => withGitHubCaller('merge', () => getForgeAdapter('github').mergeReviewArtifact({ forge: 'github', url: 'https://github.com/o/r/pull/7', cwd: '/tmp' })).then(() => 'merged', (error: Error) => error.message);
const pass = passTime;
const names = () => asked.map(([name]) => name);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  home = mkdtempSync(join(tmpdir(), 'forge-burst-'));
  vi.stubEnv('OVERDECK_HOME', home);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  resetNetworkCallsForTests();
  resetBurstPauseForTests();
  resetWriteTurnsForTests();
  from = Date.now();
  asked = [];
  pull = { state: 'open', merged: false, mergeable: true, mergeable_state: 'clean', head: { sha: 'a'.repeat(40) } };
  merges = [merged];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const { pathname } = new URL(url);
    const name = init.method === 'PUT' ? 'merge' : pathname.endsWith('/pulls/7') ? 'read' : 'checks';
    asked.push([name, Date.now() - from]); // wall-clock-ok: the clock is fake
    if (name === 'merge') return (merges.length > 1 ? merges.shift()! : merges[0]!)();
    return Response.json(name === 'read' ? pull : { total_count: 0, check_runs: [], statuses: [], state: 'success' });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('a merge in a burst pause (PAN-7625)', () => {
  it('reads the pull request again after the pause, and only then merges', async () => {
    merges = [refused(10), merged];
    const result = merge();
    await pass(15_000);
    expect(await result).toBe('merged');
    const reads = asked.filter(([name]) => name === 'read').map(([, at]) => at);
    const tries = asked.filter(([name]) => name === 'merge').map(([, at]) => at);
    expect([reads.length, tries.length]).toEqual([2, 2]);
    expect(reads[1]).toBeGreaterThanOrEqual(10_000);
    expect(tries[1]).toBeGreaterThanOrEqual(reads[1]!);
  });

  it('does not merge what is not mergeable any more after the pause', async () => {
    merges = [() => { pull = { ...pull, draft: true }; return refused(10)(); }, merged];
    const result = merge();
    await pass(15_000);
    expect(await result).toContain('still marked as draft');
    expect(names().filter((name) => name === 'merge')).toHaveLength(1);
  });

  it('is sent once more only, and its reason goes to the tries that exist', async () => {
    merges = [refused(5)];
    const result = merge();
    await pass(30_000);
    expect(passingReason(await result)).toBe('rate-limit');
    expect(names().filter((name) => name === 'merge')).toHaveLength(2);
  });

  it.each<[string, number, Array<() => Response>, number]>([
    ['that began before it: of 4 minutes', 3, [merged], 1],
    ['that its own refusal makes longer: to 2 minutes', 1, [refused(), merged], 2],
    ['that its own refusal begins: of 1 minute', 0, [refused(), merged], 2],
  ])('goes on one minute after the last refusal in a guessed pause %s', async (_, refusals, answers, tries) => {
    for (let count = 0; count < refusals; count += 1) await guess();
    // The first guess is over for a call that waits; the next refusal doubles it.
    const before = answers.length > 1 && refusals > 0 ? 60_000 : 0;
    await pass(before);
    merges = answers;
    const result = merge();
    await pass(65_000);
    expect(await result).toBe('merged');
    expect(names().filter((name) => name === 'merge')).toHaveLength(tries);
    const at = (name: string) => asked.filter(([asking]) => asking === name).at(-1)![1] - before;
    expect(at('read')).toBeGreaterThanOrEqual(60_000);
    expect(at('merge')).toBeGreaterThanOrEqual(at('read'));
    expect(at('merge')).toBeLessThan(62_000);
  });

  it('is not sent in a pause of 90 seconds, and says until when', async () => {
    await recordGitHubRefusal({ pool: 'app', bucket: 'rest', caller: 'other', refusal: { kind: 'secondary', family: 'core', retryAfterSec: 90 } as never });
    const result = merge();
    await pass(1_000);
    expect(await result).toBe(burstPauseNotice());
    expect(passingReason(await result)).toBe('rate-limit');
    expect(asked).toEqual([]);
  });
});

describe('the lookup of a pull request in a burst pause (PAN-7636)', () => {
  it('is not tried again by the short retry, although the error is wrapped', async () => {
    await recordGitHubRefusal({ pool: 'user', bucket: 'graphql', caller: 'other', refusal: { kind: 'secondary', family: 'graphql', retryAfterSec: 90 } as never });
    let ended: string | null = null;
    void withGitHubCaller('merge', () => getForgeAdapter('github').discoverArtifact({ sourceBranch: 'feature/pan-1', cwd: '/tmp' })).catch((error: Error) => { ended = error.message; });
    await pass(500);
    expect(ended).toContain('gh pr view feature/pan-1 failed: GitHub asked for a pause until');
  });
});

describe('a verdict in a burst pause (PAN-7625)', () => {
  it('is reported as not posted, for a reason that the saved verdicts know', async () => {
    await recordGitHubRefusal({ pool: 'app', bucket: 'graphql', caller: 'other', refusal: { kind: 'secondary', family: 'graphql', retryAfterSec: 90 } as never });
    const facts = { exists: true, url: 'https://github.com/o/r/pull/7', merged: false, closed: false, headSha: 'a'.repeat(40) };
    const posting = postReviewVerdict({ issueId: 'PAN-1', verdict: 'approve', body: 'ok', facts: facts as never }, { isAppConfigured: () => true });
    await pass(1_000);
    const result = await posting;
    expect(result.posted).toBe(false);
    expect(isTransientForgeError((result as { reason: string }).reason)).toBe(true);
  });
});
