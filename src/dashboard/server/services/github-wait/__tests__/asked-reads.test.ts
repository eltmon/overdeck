/**
 * PAN-7552: what an agent asks a route for is sent with every place of the budget used, also through the queue of the
 * reader. The route, the source, the reader, the door and the budget are real; only GitHub is not.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../../lib/github-quota/github-rest.js', () => ({ commitEtags: () => undefined, forgetEtags: () => undefined }));

import { GitHubBudget, setGitHubBudgetDoor } from '../../../../../lib/github-quota/budget.js';
import { gitHubNetworkCall } from '../../../../../lib/github-quota/github-door.js';
import { startLocalReader, type LocalReaderWorld } from '../../../../../lib/github-state/__tests__/local-reader-world.js';
import { SimulatedGitHub } from '../../../../../lib/github-state/__tests__/simulated-github.js';
import { InterestSet } from '../../../../../lib/github-state/interest.js';
import { TRIGGER_SPACING_MS, type GitHubStateReaderDeps } from '../../../../../lib/github-state/reader.js';
import { resetBreakersForTests } from '../../../../../lib/network/breaker.js';
import { asAsked, isDeliberate, resetNetworkCallsForTests, withNetworkLane } from '../../../../../lib/network/network-call.js';
import { addToWireTally } from '../../../../../lib/network/wire-count.js';
import { makeGitHubStateRouteLayer } from '../../../routes/github-state.js';
import type { GitHubStateSource } from '../sources.js';
import { storeSource } from '../store-source.js';

const START = Date.parse('2026-12-27T08:00:00Z');
const SECOND = 1_000;
const check = (name: string) => ({ id: 1, name, status: 'completed', conclusion: 'success' });

let github: SimulatedGitHub;
let world: LocalReaderWorld;
let budget: GitHubBudget;
let source: GitHubStateSource;
/** What reached GitHub. */
let sent: string[];
let interest: InterestSet;

/** The door that the real `graphql` and `rest` have. */
const through = <T>(what: string, answer: () => T): Promise<T> => gitHubNetworkCall({ caller: 'github-state', write: false }, async () => {
  sent.push(what);
  addToWireTally({ requests: 1, connections: 0, estimated: false });
  return answer();
});

function start(overrides: Partial<GitHubStateReaderDeps> = {}): void {
  world = startLocalReader(github, {
    graphql: (query) => through(query.startsWith('query Checks') ? 'checks' : 'pulse', () => github.answerGraphql(query)),
    rest: ((request) => through(request.path, () => ({ status: 200, ...github.answerRest(request.repo, request.path) }))) as GitHubStateReaderDeps['rest'],
    readCi: async (repo, _branch, rest) => { await rest({ repo, path: `repos/${repo}/actions/runs` }); },
    // Nobody else follows them, so their checks are not read yet.
    interest: async (repository) => new Set(interest.heldNumbers(repository)),
    heldPullRequests: (repository) => interest.heldNumbers(repository), heldRepositories: async () => interest.heldRepositories(),
    ...overrides,
  });
  const existing = { readPr: async () => null, readCi: async () => null, findIssuePr: async () => null, onChange: () => () => undefined, holdInterest: () => () => undefined };
  interest.onHold = (repository) => void world.reader.interestChanged(repository);
  source = storeSource(world.store, interest, world.reader, existing, async (_key, _row, snapshot) => snapshot);
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Looks until the budget refuses them. */
async function useUpAllPlaces(): Promise<void> {
  const look = () => withNetworkLane('pulse', () => gitHubNetworkCall({ caller: 'pr-facts', write: false }, async () => { addToWireTally({ requests: 1, connections: 0, estimated: false }); }));
  for (;;) if (!await look().then(() => true, () => false)) return;
}

/** Over HTTP, as an agent asks. */
async function get(path: string, meanwhile: () => Promise<unknown> = () => pass(TRIGGER_SPACING_MS)): Promise<{ status: number; body: unknown }> {
  const layer = makeGitHubStateRouteLayer({
    source, isPeer: () => false, isIsolated: () => false, isRegistered: async () => true, defaultBranch: () => 'main', noReviewComing: async () => null,
    localState: async ({ refresh }) => { await world.reader.refresh(typeof refresh === 'string' ? refresh : undefined); return 'off'; },
  });
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/github/${path}`));
  const answer = Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  await meanwhile();
  const { status, body } = await answer;
  return { status, body: JSON.parse(new TextDecoder().decode((body as unknown as { body: Uint8Array }).body)) as unknown };
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  for (const method of ['log', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  sent = [];
  interest = new InterestSet();
  budget = new GitHubBudget({ startedAt: START, enforced: true, log: () => undefined });
  setGitHubBudgetDoor(budget);
  github = new SimulatedGitHub();
  github.add('o/r', { prs: [{ number: 7 }, { number: 8 }], checks: { 'sha-7': [check('test')], 'sha-8': [check('test')] } });
});
afterEach(() => {
  world.stop();
  setGitHubBudgetDoor(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('what an agent asks for, with every place of the budget used (PAN-7552)', () => {
  it('a wait for checks that nobody read yet is answered', async () => {
    start();
    await pass(SECOND);
    await useUpAllPlaces();
    expect(await get('pull-requests/o/r/7/wait?until=checks')).toMatchObject({ status: 200, body: { status: 'done', reason: 'checks-green' } });
    expect(sent).toEqual(['pulse', 'checks']);
    expect(budget.report()).toMatchObject({ automatic: 20, deliberate: 1 });
  });

  it('also while the reader waits for the budget, and after its own read of the same thing was refused', async () => {
    start();
    await pass(SECOND);
    await useUpAllPlaces();
    await Promise.all([world.reader.wantChecks('o/r', 7), world.reader.wantCi('o/r'), pass(SECOND)]);
    void world.reader.refresh('o/r');
    await pass(TRIGGER_SPACING_MS);
    expect(sent).toEqual(['pulse']);
    // The refused question for several is not asked again, so these are read alone.
    expect(await get('pull-requests/o/r/7/wait?until=checks')).toMatchObject({ body: { status: 'done', reason: 'checks-green' } });
    await get('ci/o/r');
    expect(sent.slice(1).map((path) => path.split('?')[0])).toEqual(expect.arrayContaining([expect.stringContaining('sha-7'), 'repos/o/r/actions/runs']));
    const asked = sent.length;
    await pass(60 * SECOND);
    expect(sent).toHaveLength(asked);
    expect(budget.report()).toMatchObject({ automatic: 20, deliberate: asked - 1 });
  });

  it('a repository that GitHub did not confirm yet is asked for, but not for the Deacon', async () => {
    await useUpAllPlaces();
    start();
    await pass(SECOND);
    await get('local-state?refresh=o/r');
    expect(sent).toEqual([]);
    expect(await get('pull-requests/o/r/7')).toMatchObject({ status: 200, body: { headSha: 'sha-7' } });
    expect(sent).toEqual(['pulse', 'checks']);
  });

  it.each([['together', true], ['alone', false]])('what a changed store starts next was asked for by nobody, with the checks read %s', async (_how, answers) => {
    start(answers ? {} : { graphql: (query) => (query.startsWith('query Checks') ? Promise.reject(new Error('HTTP 504')) : through('pulse', () => github.answerGraphql(query))) });
    const marks: boolean[] = [];
    world.reader.onChange(() => { marks.push(isDeliberate()); });
    await pass(SECOND);
    await get('pull-requests/o/r/7');
    expect(world.store.checksFreshness('o/r', 'sha-7')?.complete).toBe(true);
    expect(marks.length).toBeGreaterThan(1);
    expect(marks).not.toContain(true);
  });

  it('a start has the same looks with and without a waiting agent (PAN-7570)', async () => {
    const lookedAt: Array<[number, number, string[]]> = [];
    for (const waits of [false, true]) {
      sent = [];
      budget = new GitHubBudget({ startedAt: Date.now(), enforced: true, log: () => undefined });
      setGitHubBudgetDoor(budget);
      start({ interest: async () => new Set([7, 8]) });
      const release = waits ? asAsked(() => source.holdInterest('pr:github.com/o/r#7')) : () => undefined;
      await pass(SECOND);
      void world.reader.refresh('o/r');
      await pass(TRIGGER_SPACING_MS);
      release();
      const { automatic, deliberate } = budget.report();
      lookedAt.push([automatic, deliberate, sent]);
      world.stop();
    }
    expect(lookedAt[0]![2]).toEqual(['pulse', 'checks', 'pulse']);
    expect(lookedAt[0]).toEqual([3, 0, lookedAt[0]![2]]);
    expect(lookedAt[1]).toEqual(lookedAt[0]);
  });

  it('what a wait needs after its first read, until the wait ends (PAN-7557)', async () => {
    const running = { ...check('test'), status: 'in_progress', conclusion: null as unknown as string };
    github.add('o/r', { prs: [{ number: 7 }], checks: { 'sha-7': [running] } });
    start();
    await pass(SECOND);
    await useUpAllPlaces();
    const wait = () => get('pull-requests/o/r/7/wait?until=checks', () => pass(50 * SECOND));
    expect(await wait()).toMatchObject({ body: { status: 'pending' } });
    github.repositories.get('o/r')!.checks['sha-7'] = [check('test')];
    expect(await wait()).toMatchObject({ body: { status: 'done', reason: 'checks-green' } });
    const { deliberate } = budget.report();
    await pass(120 * SECOND);
    expect(budget.report()).toMatchObject({ automatic: 20, deliberate });
  });

  it('the runs that a wait for CI needs, and nothing for a hold that nobody asked for (PAN-7557)', async () => {
    start({ ciUnsettled: () => ({ running: true, unidentified: false }) });
    const release = world.reader.hold('o/r');
    await pass(SECOND);
    await useUpAllPlaces();
    await pass(90 * SECOND);
    expect(sent).toEqual(['pulse']);
    release();
    const runs = () => sent.filter((what) => what.includes('/actions/')).length;
    for (let i = 0; i < 2; i += 1) await get('ci/o/r/wait', () => pass(50 * SECOND));
    expect(runs()).toBeGreaterThan(1);
  });

  it('the full list that a first answer needs (PAN-7557)', async () => {
    github.add('o/r', { prs: Array.from({ length: 31 }, (_, index) => ({ number: index + 1 })), checks: { 'sha-1': [check('test')] } });
    await useUpAllPlaces();
    start();
    await pass(SECOND);
    expect(await get('pull-requests/o/r/1')).toMatchObject({ status: 200, body: { headSha: 'sha-1' } });
    expect(sent.map((what) => what.split('?')[0])).toEqual(['pulse', 'repos/o/r/pulls', 'checks']);
  });

  it('the retry of a read that failed (PAN-7557)', async () => {
    let fails = true;
    start({ readCi: async (repo, _branch, rest) => { await rest({ repo, path: `repos/${repo}/actions/runs` }); if (fails) throw new Error('HTTP 502'); } });
    await pass(SECOND);
    await useUpAllPlaces();
    void world.reader.refresh('o/r');
    await pass(TRIGGER_SPACING_MS);
    await get('ci/o/r', () => pass(SECOND));
    fails = false;
    await pass(60 * SECOND);
    expect(sent.filter((what) => what.includes('/actions/'))).toHaveLength(2);
  });
});
