/** PAN-7625: the wait at the door while GitHub has asked for a pause. The pause file is a real one, GitHub is made up. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withGitHubTimeout } from '../../github-app-auth.js';
import { passingReason } from '../../cloister/merge-refusal.js';
import { isTransientForgeError } from '../../forge-transient.js';
import { asWaitedFor, resetNetworkCallsForTests, setDefaultNetworkLane, withDeliberateLane } from '../../network/network-call.js';
import { onBurstWait, resetBurstPauseForTests } from '../burst-pause.js';
import { withGitHubCaller } from '../caller-context.js';
import { withGitHubEvent } from '../event.js';
import { gitHubNetworkCall } from '../github-door.js';
import { githubGraphqlPartial } from '../graphql-partial.js';
import { githubGraphqlWrite } from '../graphql-write.js';
import { createMeteredOctokit } from '../octokit-meter.js';
import { activeBurstPause, GitHubQuotaPausedError, GitHubRateLimitedError, recordGitHubRefusal } from '../pause-gate.js';
import { appLimit, appRestFetch } from '../rest-meter.js';
import { runGh } from '../run-gh.js';
import { resetWriteTurnsForTests } from '../write-turn.js';

const LIMIT = { pool: 'app', bucket: 'rest', family: 'core' } as const;
const MERGE = '/repos/o/r/pulls/7/merge';
let home: string;

/** GitHub refused a call of this kind now. Without `seconds` it names no time. */
const refuse = (seconds?: number, limit: { pool: 'app' | 'user' | 'pat'; bucket: 'rest' | 'graphql'; family?: 'core' | 'actions' | 'graphql' } = LIMIT) => recordGitHubRefusal({
  pool: limit.pool, bucket: limit.bucket, caller: 'other',
  refusal: { kind: 'secondary', family: limit.family, ...(seconds === undefined ? {} : { retryAfterSec: seconds }) } as never,
});
/** Starts a call and says what became of it: when it was sent, and how it ended. */
function start(call: (send: () => Promise<string>) => Promise<unknown>) {
  const state = { sent: [] as number[], ended: null as unknown };
  const from = Date.now();
  call(async () => { state.sent.push(Date.now() - from); return 'ok'; }).then((value) => { state.ended = value; }, (error: unknown) => { state.ended = error; });
  return state;
}
const door = (options: object = {}) => (send: () => Promise<string>) => gitHubNetworkCall({ caller: 'merge', write: false, limit: LIMIT, ...options }, send);
/** In steps, because the pause is really written to a file: a clock that runs ahead of the disk would show another order. */
async function pass(ms: number): Promise<void> {
  const disk = async () => { for (let turn = 0; turn < 12; turn += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
  await disk();
  for (let left = ms; left > 0; left -= 250) {
    await vi.advanceTimersByTimeAsync(Math.min(250, left));
    await disk();
  }
}
const refusal = (seconds?: number) => new Response(JSON.stringify({ message: 'You have exceeded a secondary rate limit' }), { status: 403, headers: seconds === undefined ? {} : { 'retry-after': String(seconds) } });

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-27T17:00:00Z'), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  home = mkdtempSync(join(tmpdir(), 'burst-pause-'));
  vi.stubEnv('OVERDECK_HOME', home);
  resetNetworkCallsForTests();
  resetBurstPauseForTests();
  resetWriteTurnsForTests();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('who waits', () => {
  it.each<[string, (send: () => Promise<string>) => Promise<unknown>]>([
    ['a merge', door()],
    ['a write, whoever sends it', door({ caller: 'close-out', write: true })],
    ['a read of a close-out, which is a piece of work', (send) => withGitHubEvent('close-out', 'PAN-1', () => door({ caller: 'close-out' })(send))],
    ['what a person asked for', (send) => withDeliberateLane(() => door({ caller: 'ui' })(send))],
    ['a look that somebody waits for', (send) => asWaitedFor(() => door({ caller: 'github-state' })(send))],
    ['every read of a pan command', (send) => { setDefaultNetworkLane('foreground'); return door({ caller: 'pr-facts' })(send); }],
  ])('%s waits 3 seconds and is sent once', async (_, call) => {
    await refuse(3);
    const state = start(call);
    await pass(2_900);
    expect(state.sent).toEqual([]);
    await pass(200);
    expect(state.sent).toEqual([3_000]);
    await pass(1_000);
    expect(state).toEqual({ sent: [3_000], ended: 'ok' });
  });

  it.each(['github-state', 'close-out', 'pr-facts'] as const)('a look of %s is not sent, and does not wait', async (caller) => {
    await refuse(3);
    const state = start(door({ caller }));
    await pass(0);
    expect(state.sent).toEqual([]);
    expect(state.ended).toBeInstanceOf(GitHubQuotaPausedError);
    await pass(3_000);
    const later = start(door({ caller }));
    await pass(0);
    expect(later.ended).toBe('ok');
  });

  it('nobody waits for a pause of another kind', async () => {
    await refuse(30, { pool: 'app', bucket: 'rest', family: 'actions' });
    await refuse(30, { pool: 'user', bucket: 'rest', family: 'core' });
    const [merge, look] = [start(door()), start(door({ caller: 'github-state' }))];
    await pass(0);
    expect([merge.ended, look.ended]).toEqual(['ok', 'ok']);
  });
});

describe('how long', () => {
  it('a known pause of 90 seconds is reported at once with its end, and nothing is sent', async () => {
    await refuse(90);
    const state = start(door());
    await pass(0);
    expect(state.ended).toBeInstanceOf(GitHubQuotaPausedError);
    expect((state.ended as GitHubQuotaPausedError).until).toBe('2026-12-27T17:01:30.000Z');
    await pass(120_000);
    expect(state.sent).toEqual([]);
    // The ways that exist try a merge again and record a verdict later. They know the reason by its words.
    const { message } = state.ended as Error;
    expect(message).toMatch(/^GitHub asked for a pause until \d\d:\d\d \(secondary rate limit on core calls\)$/);
    expect(passingReason(message)).toBe('rate-limit');
    expect(isTransientForgeError(`gh pr review failed: ${message}`)).toBe(true);
  });

  it('a guess of 15 minutes holds an important call for one minute after the last refusal, and a look for all of it', async () => {
    for (let refused = 0; refused < 6; refused += 1) await refuse();
    expect(Date.parse(activeBurstPause('app', 'rest', 'core')!.until) - Date.now()).toBe(15 * 60_000);
    await pass(20_000);
    const state = start(door());
    await pass(39_000);
    expect(state.sent).toEqual([]);
    await pass(1_500);
    expect(state.sent).toEqual([40_000]);
    const look = start(door({ caller: 'github-state' }));
    await pass(0);
    expect(look.ended).toBeInstanceOf(GitHubQuotaPausedError);
  });

  it('what GitHub says replaces a guess', async () => {
    for (let refused = 0; refused < 6; refused += 1) await refuse();
    await refuse(5);
    const state = start(door());
    await pass(5_000);
    expect(state.sent).toEqual([5_000]);
  });

  it('a pause that grows is waited for within the same 60 seconds, and then reported', async () => {
    await refuse(10);
    const [short, long] = [start(door()), start(door())];
    await pass(5_000);
    await refuse(30);
    await pass(30_000);
    expect(short.sent).toEqual([35_000]);
    await pass(1_000);
    expect(long.sent).toHaveLength(1);

    await refuse(50);
    const third = start(door());
    await pass(40_000);
    await refuse(40);
    await pass(60_000);
    expect(third.sent).toEqual([]);
    expect(third.ended).toBeInstanceOf(GitHubQuotaPausedError);
  });
});

describe('after the pause', () => {
  it('several calls do not start in the same moment', async () => {
    await refuse(3);
    const states = Array.from({ length: 4 }, () => start(door({ program: true })));
    await pass(5_000);
    expect(states.flatMap(({ sent }) => sent)).toEqual([3_000, 3_250, 3_500, 3_750]);
  });

  it('a call whose caller left is not sent', async () => {
    await refuse(3);
    const left = new AbortController();
    const state = start(door({ signal: left.signal }));
    await pass(1_000);
    left.abort(new Error('left'));
    await pass(5_000);
    expect(state).toEqual({ sent: [], ended: new Error('left') });
  });

  it('a waiting call is never given up as busy, although it may wait for its turn for only 5 seconds', async () => {
    await refuse(40);
    const state = start(door({ write: true, waitLimitMs: 5_000 }));
    await pass(40_000);
    expect(state).toEqual({ sent: [40_000], ended: 'ok' });
  });

  it('a pause that begins while a call waits for its turn is seen before the call is sent', async () => {
    let finish!: () => void;
    for (let slot = 0; slot < 4; slot += 1) void gitHubNetworkCall({ caller: 'merge', write: false }, () => new Promise<void>((resolve) => { finish = resolve; }));
    const state = start(door());
    await pass(100);
    await refuse(3);
    finish();
    await pass(2_900);
    expect(state.sent).toEqual([]);
    await pass(200);
    expect(state.sent).toEqual([3_100]);
  });

  it('tells its listeners once that a call waits', async () => {
    const told = vi.fn();
    onBurstWait(told);
    await refuse(3);
    start(door());
    start(door({ caller: 'github-state' }));
    await pass(4_000);
    expect(told).toHaveBeenCalledTimes(1);
  });
});

describe('a call inside another one', () => {
  it('the outer one waits, longer than its own time limit, and no limit is reached', async () => {
    const sent: number[] = [];
    const github = vi.fn(async () => { sent.push(Date.now()); return new Response('{"merged":true}'); });
    await refuse(40);
    const from = Date.now();
    const merged = withGitHubTimeout(`PUT ${MERGE}`, async (signal) => (await withGitHubCaller('merge', () => appRestFetch(MERGE, { method: 'PUT', signal }, github as never))).json(), { timeoutMs: 30_000, limit: appLimit(MERGE) });
    await pass(41_000);
    expect(await merged).toEqual({ merged: true });
    expect(sent.map((at) => at - from)).toEqual([40_000]);
  });

  it('one that is refused inside is repeated by the outer one, once', async () => {
    const github = vi.fn(async () => refusal(5));
    const merged = withGitHubTimeout(`PUT ${MERGE}`, async (signal) => withGitHubCaller('merge', () => appRestFetch(MERGE, { method: 'PUT', signal }, github as never)), { limit: appLimit(MERGE) }).catch((error: unknown) => error);
    await pass(20_000);
    expect(await merged).toBeInstanceOf(GitHubRateLimitedError);
    expect(github).toHaveBeenCalledTimes(2);
  });

  it('an outer one that names no limit does not repeat it without a wait', async () => {
    const github = vi.fn(async () => refusal(5));
    const merged = withGitHubTimeout(`PUT ${MERGE}`, async (signal) => withGitHubCaller('merge', () => appRestFetch(MERGE, { method: 'PUT', signal }, github as never))).catch((error: unknown) => error);
    await pass(10_000);
    expect(await merged).toBeInstanceOf(GitHubRateLimitedError);
    expect(github).toHaveBeenCalledTimes(1);
  });

  it('ends at once for a caller that has to look again', async () => {
    await refuse(3);
    const state = start(door({ inPause: 'stop' }));
    await pass(5_000);
    expect(state.sent).toEqual([]);
    expect(state.ended).toBeInstanceOf(GitHubQuotaPausedError);
  });
});

describe('a call that GitHub refuses first', () => {
  const userToken = async () => 't';
  const graphqlAnswer = () => new Response(JSON.stringify({ data: { ok: true } }));
  /** Refuses the first requests, then answers. */
  const github = (refusals: number, answer: () => Response) => {
    let left = refusals;
    return vi.fn(async () => (left-- > 0 ? refusal(3) : answer()));
  };
  /** Each door that sends requests itself, as a call that is waited for. */
  const doors: Array<[string, (fetchImpl: typeof fetch) => Promise<unknown>, () => Response]> = [
    ['the App', (fetchImpl) => withGitHubCaller('review', () => appRestFetch('/repos/o/r/issues/1', { method: 'PATCH' }, fetchImpl)), () => new Response('{}')],
    ['a GraphQL read', (fetchImpl) => githubGraphqlPartial('query{ok}', {}, { caller: 'merge' }, { fetchImpl, userToken }), graphqlAnswer],
    ['a GraphQL write', (fetchImpl) => githubGraphqlWrite('mutation{ok}', {}, { caller: 'lifecycle' }, { fetchImpl, userToken }), graphqlAnswer],
    ['Octokit', (fetchImpl) => createMeteredOctokit({ request: { fetch: fetchImpl } }, 'tracker-client').request('PATCH /repos/o/r/issues/1'), () => new Response('{}', { headers: { 'content-type': 'application/json' } })],
  ];

  it.each(doors)('%s sends it once more after the pause', async (_, call, answer) => {
    const fetchImpl = github(1, answer);
    const ended = call(fetchImpl as never).then(() => 'ok', (error: unknown) => error);
    await pass(2_900);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await pass(2_000);
    expect(await ended).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(doors)('%s reports a second refusal', async (_, call, answer) => {
    const fetchImpl = github(5, answer);
    const ended = call(fetchImpl as never).then(() => 'ok', (error: unknown) => error);
    await pass(30_000);
    expect(await ended).toBeInstanceOf(GitHubRateLimitedError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(doors)('%s does not repeat one that has waited already', async (_, call, answer) => {
    const fetchImpl = github(5, answer);
    for (const limit of [LIMIT, { pool: 'user', bucket: 'graphql', family: 'graphql' }, { pool: 'pat', bucket: 'rest', family: 'core' }] as const) await refuse(3, limit);
    const ended = call(fetchImpl as never).then(() => 'ok', (error: unknown) => error);
    await pass(30_000);
    expect(await ended).toBeInstanceOf(GitHubRateLimitedError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('waits also when the pause could not be written to its file', async () => {
    vi.stubEnv('OVERDECK_HOME', '/dev/null/nowhere');
    const fetchImpl = github(1, graphqlAnswer);
    const ended = githubGraphqlWrite('mutation{ok}', {}, { caller: 'lifecycle' }, { fetchImpl: fetchImpl as never, userToken }).then(() => 'ok', (error: unknown) => error);
    await pass(2_900);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await pass(500);
    expect(await ended).toBe('ok');
  });

  it('a look is not repeated', async () => {
    const fetchImpl = github(1, graphqlAnswer);
    const ended = githubGraphqlPartial('query{ok}', {}, { caller: 'github-state' }, { fetchImpl: fetchImpl as never, userToken }).catch((error: unknown) => error);
    await pass(30_000);
    expect(await ended).toBeInstanceOf(GitHubRateLimitedError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  const trace = (requests: number) => Array.from({ length: requests }, () => '* Request to https://api.github.com/graphql\n').join('');
  it.each<[string, string[], number, number]>([
    ['a gh that reads', ['pr', 'view', '7'], 2, 2],
    ['a gh that writes with one request', ['api', '--method', 'POST', 'repos/o/r/pulls/7/reviews'], 1, 2],
    ['a gh that writes and sent two requests', ['pr', 'comment', '7', '--body', 'x'], 2, 1],
    ['a gh that writes and does not say what it sent', ['pr', 'comment', '7', '--body', 'x'], 0, 1],
  ])('%s', async (_, args, requests, runs) => {
    const exec = vi.fn(async () => {
      if (exec.mock.calls.length > 1) return { stdout: 'done' };
      throw Object.assign(new Error('Command failed'), { stderr: `${trace(requests)}HTTP 403: You have exceeded a secondary rate limit\n` });
    });
    const ended = runGh(args, { caller: 'review', exec: exec as never }).then(({ stdout }) => stdout, (error: unknown) => error);
    await pass(62_000);
    expect(exec).toHaveBeenCalledTimes(runs);
    if (runs === 2) expect(await ended).toBe('done');
    else expect(await ended).toBeInstanceOf(GitHubRateLimitedError);
  });
});
