/**
 * PAN-6442 FR-21: getPrFacts shares one in-flight forge read per issue and
 * caller tier, never serves an error from cache, lets `fresh` replace an
 * in-flight read, and serves a success for 60 s.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchIssuePullRequest: vi.fn(),
}));

vi.mock('../../overdeck/pull-requests.js', () => ({ fetchIssuePullRequest: mocks.fetchIssuePullRequest }));
vi.mock('../../project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../project-repos.js')>()),
  resolveProjectReposForIssue: () => [],
}));

import { callSite } from '../../call-site.js';
import { withGitHubCaller } from '../../github-quota/caller-context.js';
import { forgetPrFacts, getPrFacts, resetPrFactsCache } from '../pr-facts.js';

/** A forge read that stays pending until `resolve` is called. */
function deferredRead(result: { pr: null; error?: string }) {
  let resolve!: () => void;
  const promise = new Promise<typeof result>((done) => { resolve = () => done(result); });
  return { promise, resolve };
}

describe('getPrFacts single-flight (PAN-6442)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    resetPrFactsCache();
    mocks.fetchIssuePullRequest.mockReset();
    mocks.fetchIssuePullRequest.mockResolvedValue({ pr: null });
  });

  afterEach(() => {
    resetPrFactsCache();
    vi.useRealTimers();
  });

  it('concurrent getPrFacts for one issue run one forge read', async () => {
    const read = deferredRead({ pr: null });
    mocks.fetchIssuePullRequest.mockReturnValueOnce(read.promise);

    const first = getPrFacts('PAN-6442');
    const second = getPrFacts('pan-6442');
    read.resolve();

    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(mocks.fetchIssuePullRequest).toHaveBeenCalledTimes(1);
  });

  it('an error result is not cached', async () => {
    mocks.fetchIssuePullRequest.mockResolvedValueOnce({ pr: null, error: 'gh pr list failed' });

    const failed = await getPrFacts('PAN-6442');
    expect(failed.error).toContain('gh pr list failed');

    await getPrFacts('PAN-6442');
    expect(mocks.fetchIssuePullRequest).toHaveBeenCalledTimes(2);
  });

  it('fresh invalidates an in-flight read', async () => {
    const read = deferredRead({ pr: null });
    mocks.fetchIssuePullRequest.mockReturnValueOnce(read.promise);

    const stale = getPrFacts('PAN-6442');
    const fresh = getPrFacts('PAN-6442', {}, { fresh: true });
    read.resolve();
    await Promise.all([stale, fresh]);

    expect(mocks.fetchIssuePullRequest).toHaveBeenCalledTimes(2);
    // The fresh read is what later callers see.
    await getPrFacts('PAN-6442');
    expect(mocks.fetchIssuePullRequest).toHaveBeenCalledTimes(2);
  });

  it('forgets the facts of one issue only (PAN-7389)', async () => {
    await getPrFacts('PAN-1');
    await getPrFacts('PAN-2');
    forgetPrFacts('pan-1');
    await getPrFacts('PAN-2');
    expect(mocks.fetchIssuePullRequest).toHaveBeenCalledTimes(2);
    await getPrFacts('PAN-1');
    expect(mocks.fetchIssuePullRequest).toHaveBeenCalledTimes(3);
  });

  it("an essential caller does not join a close-out caller's in-flight read", async () => {
    const read = deferredRead({ pr: null });
    mocks.fetchIssuePullRequest.mockReturnValueOnce(read.promise);

    const closeOut = withGitHubCaller('close-out', () => getPrFacts('PAN-6442'));
    const essential = getPrFacts('PAN-6442');
    await essential;
    expect(mocks.fetchIssuePullRequest).toHaveBeenCalledTimes(2);

    read.resolve();
    await closeOut;
  });

  it('a success is served from cache within 60 s and re-read after', async () => {
    await getPrFacts('PAN-6442');

    vi.advanceTimersByTime(59_000);
    await getPrFacts('PAN-6442');
    expect(mocks.fetchIssuePullRequest).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_000);
    await getPrFacts('PAN-6442');
    expect(mocks.fetchIssuePullRequest).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a reader of its own', { fetchGitHubPr: (id: string) => mocks.fetchIssuePullRequest(id) }, {}],
    ['a branch', {}, { preferBranch: 'feature/pan-6442' }],
  ])('a read with %s, which is not kept, names who asked (PAN-7529)', async (_what, deps, options) => {
    let asker: string | undefined;
    mocks.fetchIssuePullRequest.mockImplementation(async () => {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      asker = callSite();
      return { pr: null };
    });
    async function somePatrol(): Promise<void> {
      const facts = getPrFacts('PAN-6442', deps as never, options);
      await facts;
    }
    await somePatrol();
    expect(asker).toContain('somePatrol');
  });
});
