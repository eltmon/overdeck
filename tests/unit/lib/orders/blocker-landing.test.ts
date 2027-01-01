/** PAN-8314: when a merged blocker releases its dependents, the words of one that does not, and how other processes ask. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ dashboardFetch: vi.fn() }));
vi.mock('../../../../src/lib/dashboard-client/agent-credential.js', () => ({ dashboardFetch: mocks.dashboardFetch }));

import { blockerClauses, blockerWord, judgeBlockerLanding, type BlockerFacts, type BlockerLanding } from '../../../../src/lib/orders/blocker-landing.js';
import { LANDING_REQUEST_TIMEOUT_MS, readBlockerLandings, setBlockerLandingSource } from '../../../../src/lib/orders/blocker-landing-source.js';

const LANDED: BlockerFacts = { closed: false, merged: [{ number: 1, finishes: true }], openPullRequest: null, openBranch: null, hold: null, takenBack: false, main: 'green' };
const more = (why: string) => ({ state: 'more-to-land', why });

describe('judgeBlockerLanding', () => {
  it.each<[string, Partial<BlockerFacts>, object | null]>([
    ['merged, finished and green', {}, { state: 'landed' }],
    ['main is checked', { main: 'checking' }, { state: 'main-checking' }],
    ['main is red', { main: 'red' }, { state: 'main-red' }],
    ['main is not known', { main: 'unknown' }, { state: 'main-unknown' }],
    ['no settled listing', { merged: null }, null],
    ['nothing merged', { merged: [] }, null],
    ['closed', { closed: true }, null],
    ['closed and taken back', { closed: true, takenBack: true }, { state: 'taken-back' }],
    ['another pull request is open', { openPullRequest: 7 }, more('pull request #7 of it is still open')],
    ['the close-out holds it', { hold: 'it was reopened after its merge' }, more('it was reopened after its merge')],
    ['only a part merged', { merged: [{ number: 1, finishes: false }] }, more('no merged pull request finishes it')],
    ['the text is not known', { merged: [{ number: 2, finishes: null }, { number: 1, finishes: false }] }, null],
    ['one of two finishes it', { merged: [{ number: 2, finishes: null }, { number: 1, finishes: true }] }, { state: 'landed' }],
    ['a branch is not merged', { openBranch: 'fix/pan-1' }, more('the pushed branch fix/pan-1 has commits that are not merged')],
    ['the refs could not be read', { openBranch: undefined }, null],
    // The order of the rules.
    ['taken back wins over an open pull request', { takenBack: true, openPullRequest: 7 }, { state: 'taken-back' }],
    ['an open pull request wins over the hold', { openPullRequest: 7, hold: 'h' }, more('pull request #7 of it is still open')],
    ['the hold wins over an unknown text', { hold: 'h', merged: [{ number: 1, finishes: null }] }, more('h')],
    ['a part wins over a branch', { merged: [{ number: 1, finishes: false }], openBranch: 'b' }, more('no merged pull request finishes it')],
    ['a branch wins over a red main', { openBranch: 'b', main: 'red' }, more('the pushed branch b has commits that are not merged')],
  ])('%s', (_name, over, landing) => {
    expect(judgeBlockerLanding({ ...LANDED, ...over })).toEqual(landing);
  });
});

describe('the words', () => {
  it.each<[BlockerLanding | undefined, string, string, string | null]>([
    [undefined, 'PAN-A must land first', 'PAN-A and PAN-C must land first', null],
    [{ state: 'main-checking' }, 'PAN-A is merged and main is being checked', 'PAN-A and PAN-C are merged and main is being checked', 'merged, main is being checked'],
    [{ state: 'main-red' }, 'PAN-A is merged and main is red', 'PAN-A and PAN-C are merged and main is red', 'merged, main is red'],
    [{ state: 'main-unknown' }, 'PAN-A is merged and it is not known whether main is green', 'PAN-A and PAN-C are merged and it is not known whether main is green', 'merged, main is not known'],
    [{ state: 'more-to-land', why: 'w' }, 'PAN-A is merged in part: w', 'PAN-A and PAN-C are merged in part: w', 'merged in part'],
    [{ state: 'taken-back' }, 'the merge of PAN-A was taken back', 'the merge of PAN-A and PAN-C was taken back', 'taken back'],
  ])('%j', (landing, one, two, word) => {
    const landings = landing ? { 'PAN-A': landing, 'PAN-C': { ...landing } } : {};
    expect(blockerClauses(['PAN-A'], landings)).toBe(one);
    expect(blockerClauses(['PAN-A', 'PAN-C'], landings)).toBe(two);
    expect(blockerWord(landing)).toBe(word);
  });

  it('groups blockers of one state, and joins the groups', () => {
    expect(blockerClauses(['PAN-A', 'PAN-B', 'PAN-C', 'PAN-D', 'PAN-E'], {
      'PAN-B': { state: 'main-red' }, 'PAN-D': { state: 'more-to-land', why: 'x' }, 'PAN-E': { state: 'more-to-land', why: 'y' },
    })).toBe('PAN-A and PAN-C must land first, and PAN-B is merged and main is red, and PAN-D is merged in part: x, and PAN-E is merged in part: y');
  });
});

describe('readBlockerLandings', () => {
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  beforeEach(() => { mocks.dashboardFetch.mockReset(); });
  afterEach(() => { setBlockerLandingSource(null); vi.useRealTimers(); });

  it('reads the source of the dashboard, each id once, and has no entries when it fails', async () => {
    const source = vi.fn(async () => new Map([['PAN-1', { state: 'landed' as const }]]));
    setBlockerLandingSource(source);
    expect([...await readBlockerLandings(['pan-1', 'PAN-1', 'nonsense'])]).toEqual([['PAN-1', { state: 'landed' }]]);
    expect(source.mock.calls).toEqual([[['PAN-1']]]);
    source.mockRejectedValueOnce(new Error('no'));
    expect((await readBlockerLandings(['PAN-1'])).size).toBe(0);
    expect((await readBlockerLandings([])).size).toBe(0);
    expect(mocks.dashboardFetch).not.toHaveBeenCalled();
  });

  it('asks the dashboard without a source, 200 ids at a time, and keeps only valid landings', async () => {
    mocks.dashboardFetch.mockImplementation(async (path: string) => answer({ landings: path.includes('PAN-201')
      ? { 'PAN-201': { state: 'main-red' } }
      : { 'PAN-1': { state: 'landed' }, 'PAN-2': { state: 'more-to-land', why: 'w' }, 'PAN-3': { state: 'more-to-land' }, 'PAN-4': { state: 'new' }, 'PAN-5': null } }));
    const landings = await readBlockerLandings(Array.from({ length: 201 }, (_, index) => `PAN-${index + 1}`));
    expect(Object.fromEntries(landings)).toEqual({ 'PAN-1': { state: 'landed' }, 'PAN-2': { state: 'more-to-land', why: 'w' }, 'PAN-201': { state: 'main-red' } });
    expect(mocks.dashboardFetch.mock.calls.map(([path]) => String(path).split('=')[1]!.split(',').length)).toEqual([200, 1]);
    expect(mocks.dashboardFetch.mock.calls[1]![0]).toBe('/api/backlog/blocker-landings?issues=PAN-201');
  });

  it.each<[string, () => Promise<Response>]>([
    ['an error', async () => { throw new Error('ECONNREFUSED'); }],
    ['a refusal', async () => answer({ landings: { 'PAN-1': { state: 'landed' } } }, 500)],
    ['an answer without landings', async () => answer({})],
    ['an answer that is no JSON', async () => new Response('<html>')],
  ])('has no entries after %s', async (_name, fetch) => {
    mocks.dashboardFetch.mockImplementation(fetch);
    expect((await readBlockerLandings(['PAN-1'])).size).toBe(0);
  });

  it('has no entries when the dashboard does not answer in time', async () => {
    vi.useFakeTimers();
    mocks.dashboardFetch.mockReturnValue(new Promise(() => undefined));
    const read = readBlockerLandings(['PAN-1']);
    await vi.advanceTimersByTimeAsync(LANDING_REQUEST_TIMEOUT_MS);
    expect((await read).size).toBe(0);
    expect((mocks.dashboardFetch.mock.calls[0]![1] as RequestInit).signal!.aborted).toBe(true);
  });
});
