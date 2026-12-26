/** PAN-7420: a check that ends does not read the pull request again; what a look sees of the checks is still current. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getPrFacts: vi.fn(), reviews: vi.fn() }));
vi.mock('../pr-facts.js', async (original) => ({ ...(await original<typeof import('../pr-facts.js')>()), getPrFacts: mocks.getPrFacts }));
vi.mock('../forge-approval-at-head.js', async (original) => ({ ...(await original<typeof import('../forge-approval-at-head.js')>()), defaultReadGitHubReviews: mocks.reviews }));
vi.mock('../../tracker-utils.js', async (original) => ({
  ...(await original<typeof import('../../tracker-utils.js')>()), resolveGitHubPullRequestRepo: () => ({ owner: 'O', repo: 'R' }),
}));

import { previewPrFacts, resetPrFactsPreviewForTests } from '../pr-facts-preview.js';
import { previewReviews, resetPreviewGateForTests } from '../preview-gate.js';
import { gitHubSays, putPr, ran, running, sha, startWorld, world, type Check } from './pr-facts-world.js';

let stop: () => void;
let checks: Check[];
const put = (next: Check[], over = {}) => { checks = next; putPr(7, next, over); };
const look = async () => {
  const facts = await previewPrFacts('PAN-7');
  await previewReviews('O/R', 7);
  return facts;
};
const readTimes = () => [mocks.getPrFacts.mock.calls.length, mocks.reviews.mock.calls.length];

beforeEach(() => {
  resetPrFactsPreviewForTests();
  resetPreviewGateForTests();
  stop = startWorld();
  mocks.getPrFacts.mockReset().mockImplementation(async (id: string) => gitHubSays(id, checks));
  mocks.reviews.mockReset().mockImplementation(async () => ({ headRefOid: world.prs.get(7)!.headSha, reviews: [] }));
});
afterEach(() => stop());

describe('a look at a pull request while its CI runs', () => {
  it('reads it once for 17 checks, and sees each of them end', async () => {
    const names = Array.from({ length: 17 }, (_, i) => (i === 0 ? 'test' : `job ${i}`));
    const seen: Array<[string, number | undefined, string]> = [];
    for (let done = 0; done <= 17; done += 1) {
      put(names.map((name, i) => (i < done ? ran(name) : running(name))));
      const facts = await look();
      seen.push([facts.checks, facts.pendingChecks, facts.testChecks]);
    }
    expect(readTimes()).toEqual([1, 1]);
    expect(seen[0]).toEqual(['pending', 17, 'pending']);
    expect(seen[1]).toEqual(['pending', 16, 'green']);
    expect(seen[17]).toEqual(['green', 0, 'green']);
  });

  it('reads it once more when a check fails, for its link, and not again when others end', async () => {
    put([running('lint'), running('build')]);
    await look();
    put([ran('lint', 'failure', 'https://ci.example/1'), running('build')]);
    expect(await look()).toMatchObject({ checks: 'red', checkFailures: [{ name: 'lint', targetUrl: 'https://ci.example/1' }] });
    expect(readTimes()).toEqual([2, 2]);
    put([ran('lint', 'failure'), ran('build')]);
    expect(await look()).toMatchObject({ checks: 'red', pendingChecks: 0, checkFailures: [{ name: 'lint', targetUrl: 'https://ci.example/1' }] });
    expect(readTimes()).toEqual([2, 2]);
  });

  it.each([
    ['a push', { headSha: sha('b') }], ['a comment or a review', { updatedAt: 'u2' }], ['a decision', { reviewDecision: 'APPROVED' }],
    ['a conflict', { mergeable: false }], ['a draft', { isDraft: true }],
  ])('reads it again after %s', async (_, over) => {
    put([ran('lint')]);
    await look();
    put([ran('lint')], over);
    await look();
    expect(readTimes()).toEqual([2, 2]);
  });

  it('keeps the checks of the last read while nobody read them locally', async () => {
    checks = [ran('lint')];
    putPr(7, [], { checksRead: false });
    expect(await look()).toMatchObject({ checks: 'green' });
  });

  it('does not lay the checks of a new head over the answer about the old one', async () => {
    put([ran('lint')], { headSha: sha('b') });
    mocks.getPrFacts.mockImplementation(async (id: string) => gitHubSays(id, [running('lint')], { headSha: sha('a') }));
    expect(await look()).toMatchObject({ headSha: sha('a'), checks: 'pending' });
  });
});
