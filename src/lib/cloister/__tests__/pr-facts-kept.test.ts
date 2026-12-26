/** PAN-7420: what a look knows of a pull request survives a restart, and no decision reads it. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getPrFacts: vi.fn(), reviews: vi.fn() }));
vi.mock('../pr-facts.js', async (original) => ({ ...(await original<typeof import('../pr-facts.js')>()), getPrFacts: mocks.getPrFacts }));
vi.mock('../forge-approval-at-head.js', async (original) => ({ ...(await original<typeof import('../forge-approval-at-head.js')>()), defaultReadGitHubReviews: mocks.reviews }));
vi.mock('../../tracker-utils.js', async (original) => ({
  ...(await original<typeof import('../../tracker-utils.js')>()), resolveGitHubPullRequestRepo: () => ({ owner: 'O', repo: 'R' }),
}));

import { KeptAnswers } from '../../kept-answers.js';
import { evaluateIssueMergeGate } from '../merge-gate.js';
import { keepPullRequestAnswers, previewPrFacts, resetPrFactsPreviewForTests } from '../pr-facts-preview.js';
import { previewReviews, resetPreviewGateForTests } from '../preview-gate.js';
import { gitHubSays, putPr, ran, sha, startWorld, world } from './pr-facts-world.js';

const NUMBERS = [1, 2, 3, 4, 5];
let dir: string;
let stop: () => void;
let kept: KeptAnswers<unknown>;

function start(): void {
  resetPrFactsPreviewForTests();
  resetPreviewGateForTests();
  keepPullRequestAnswers(kept = new KeptAnswers<unknown>('pull-requests', { path: join(dir, 'kept.json') }));
  mocks.getPrFacts.mockClear();
  mocks.reviews.mockClear();
}
const restart = async () => { await kept.flush(); start(); };
const lookAtAll = async () => { for (const number of NUMBERS) { await previewPrFacts(`PAN-${number}`); await previewReviews('O/R', number); } };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pr-facts-kept-'));
  stop = startWorld();
  for (const number of NUMBERS) putPr(number, [ran('test')]);
  mocks.getPrFacts.mockReset().mockImplementation(async (id: string) => gitHubSays(id, [ran('test')], { approved: true, approvedAtHead: true, reviewDecision: 'APPROVED' }));
  mocks.reviews.mockReset().mockImplementation(async (_: string, number: number) => ({ headRefOid: world.prs.get(number)!.headSha, reviews: [] }));
  start();
});
afterEach(() => {
  keepPullRequestAnswers(null);
  stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('after a restart', () => {
  it('no pull request is read that did not change', async () => {
    await lookAtAll();
    expect(mocks.getPrFacts).toHaveBeenCalledTimes(5);
    await restart();
    expect(await previewPrFacts('PAN-3')).toMatchObject({ number: 3, approved: true, checks: 'green' });
    await lookAtAll();
    expect(mocks.getPrFacts).not.toHaveBeenCalled();
    expect(mocks.reviews).not.toHaveBeenCalled();
  });

  it('only the one that was pushed to meanwhile is read', async () => {
    await lookAtAll();
    putPr(4, [ran('test')], { headSha: sha('b') });
    await restart();
    await lookAtAll();
    expect(mocks.getPrFacts.mock.calls.map(([id]) => id)).toEqual(['PAN-4']);
    expect(mocks.reviews.mock.calls.map(([, number]) => number)).toEqual([4]);
  });

  it.each([
    ['failed', { error: 'lost' }], ['was about an older head', { headSha: sha('9') }], ['did not know yet whether it can merge', { mergeable: null }],
  ])('an answer that %s is asked for again', async (_, over) => {
    mocks.getPrFacts.mockImplementation(async (id: string) => gitHubSays(id, [ran('test')], over));
    await previewPrFacts('PAN-1');
    await restart();
    await previewPrFacts('PAN-1');
    expect(mocks.getPrFacts).toHaveBeenCalledTimes(1);
  });

  it('the merge gate reads GitHub, whatever was kept', async () => {
    await lookAtAll();
    await restart();
    mocks.getPrFacts.mockImplementation(async (id: string) => gitHubSays(id, [ran('test', 'failure')]));
    const gate = await evaluateIssueMergeGate('PAN-1', {}, { fresh: true });
    expect(mocks.getPrFacts).toHaveBeenCalledWith('PAN-1', {}, expect.objectContaining({ fresh: true }));
    expect(gate).toMatchObject({ ready: false });
  });
});
