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
import { isDeliberate, resetNetworkCallsForTests, withNetworkLane } from '../../../../../lib/network/network-call.js';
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
    interest: async () => new Set(), // Nobody follows them, so their checks are not read yet.
    ...overrides,
  });
  const existing = { readPr: async () => null, readCi: async () => null, findIssuePr: async () => null, onChange: () => () => undefined, holdInterest: () => () => undefined };
  source = storeSource(world.store, new InterestSet(), world.reader, existing, async (_key, _row, snapshot) => snapshot);
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Looks until the budget refuses them. */
async function useUpAllPlaces(): Promise<void> {
  const look = () => withNetworkLane('pulse', () => gitHubNetworkCall({ caller: 'pr-facts', write: false }, async () => { addToWireTally({ requests: 1, connections: 0, estimated: false }); }));
  for (;;) if (!await look().then(() => true, () => false)) return;
}

/** Over HTTP, as an agent asks. */
async function get(path: string): Promise<{ status: number; body: unknown }> {
  const layer = makeGitHubStateRouteLayer({
    source, isPeer: () => false, isIsolated: () => false, isRegistered: async () => true, defaultBranch: () => 'main', noReviewComing: async () => null,
    localState: async ({ refresh }) => { await world.reader.refresh(typeof refresh === 'string' ? refresh : undefined); return 'off'; },
  });
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/github/${path}`));
  const answer = Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  await pass(TRIGGER_SPACING_MS);
  const { status, body } = await answer;
  return { status, body: JSON.parse(new TextDecoder().decode((body as unknown as { body: Uint8Array }).body)) as unknown };
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  for (const method of ['log', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  sent = [];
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
});
