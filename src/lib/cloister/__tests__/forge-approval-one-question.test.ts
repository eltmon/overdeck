/** PAN-7523: whether a head is approved is one question, and only a complete answer approves anything. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn() }));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));

import { defaultReadGitHubReviews, readForgeApprovalAtHead } from '../forge-approval-at-head.js';
import { sha, World, type Pr } from './pull-request-world.js';

const HEAD = sha('a');
const facts = { forge: 'github' as const, url: 'https://github.com/O/R/pull/7', number: 7, headSha: HEAD };
const BOT = { __typename: 'Bot', login: 'overdeck-agent' };
const OPERATOR = { __typename: 'User', login: 'operator' };
const MEMBER = { __typename: 'User', login: 'member' };
let ids = 0;
const review = (state: string, author: { __typename: string; login: string }, authorAssociation: string, oid = HEAD, databaseId = ids += 1): Pr['reviews'][number] => (
  { id: `R${databaseId}`, databaseId, state, submittedAt: '2026-12-28T10:00:00Z', authorAssociation, author, commit: { oid } });
const byBot = (state: string, oid?: string, id?: number) => review(state, BOT, 'CONTRIBUTOR', oid, id);
const byMember = (state: string, oid?: string, id?: number) => review(state, MEMBER, 'MEMBER', oid, id);

let world: World;
const read = () => readForgeApprovalAtHead(facts, undefined, async () => ['overdeck-agent[bot]', 'operator']);
/** Answers with the page as `change` leaves it. */
const answerWith = (change: (answer: { errors?: unknown; data: { repository: { pullRequest: any } | null } | null }) => void) => {
  mocks.runGh.mockImplementation(async (args: string[]) => {
    const answer = JSON.parse((await world.runGh(args)).stdout);
    change(answer);
    return { stdout: JSON.stringify(answer) };
  });
};

beforeEach(() => {
  ids = 0;
  world = new World();
  mocks.runGh.mockReset().mockImplementation(world.runGh);
});

describe('the approval of a head', () => {
  it.each<[string, Pr['reviews'], string]>([
    ['by the bot of the App', [byBot('APPROVED')], 'approved'],
    ['by a member', [byMember('APPROVED')], 'approved'],
    ['of an older head', [byBot('APPROVED', sha('b'))], 'not-approved'],
    ['by a stranger', [review('APPROVED', { __typename: 'User', login: 'someone' }, 'NONE')], 'not-approved'],
    ['by a person with the name of the bot', [review('APPROVED', { __typename: 'User', login: 'overdeck-agent' }, 'CONTRIBUTOR')], 'not-approved'],
    ['withdrawn: changes requested after it', [byBot('APPROVED'), byBot('CHANGES_REQUESTED')], 'not-approved'],
    ['withdrawn: dismissed', [byBot('DISMISSED')], 'not-approved'],
    ['while a member asks for changes', [byMember('CHANGES_REQUESTED'), byBot('APPROVED')], 'not-approved'],
    ['followed by a comment', [byBot('APPROVED'), byBot('COMMENTED')], 'approved'],
    ['by number and not by place in the list', [byBot('APPROVED', HEAD, 20), byBot('CHANGES_REQUESTED', HEAD, 10)], 'approved'],
    ['by an identity of Overdeck that was a member when it asked for changes: one reviewer, the later verdict', [review('CHANGES_REQUESTED', OPERATOR, 'MEMBER'), review('APPROVED', OPERATOR, 'CONTRIBUTOR')], 'approved'],
    ['by the same one the other way round', [review('APPROVED', OPERATOR, 'MEMBER'), review('CHANGES_REQUESTED', OPERATOR, 'CONTRIBUTOR')], 'not-approved'],
    ['by nobody', [], 'not-approved'],
  ])('%s', async (_what, reviews, kind) => {
    world.put(7, { reviews });
    expect(await read()).toMatchObject({ kind });
    expect(world.sent).toEqual(['api graphql']);
  });

  it('judges more than 100 reviews, in one question for each 100', async () => {
    const comments = Array.from({ length: 100 }, () => byMember('COMMENTED'));
    world.put(7, { reviews: [byBot('APPROVED'), ...comments, byBot('CHANGES_REQUESTED')] });
    expect(await read()).toEqual({ kind: 'not-approved' });
    expect(world.sent).toHaveLength(2);
    expect((await defaultReadGitHubReviews('O/R', 7)).reviews).toHaveLength(102);
  });

  it('a push proves nothing, also one between two pages', async () => {
    world.put(7, { head: sha('b'), reviews: [byBot('APPROVED')] });
    expect(await read()).toEqual({ kind: 'unproven' });
    world.put(7, { head: HEAD, reviews: [byBot('APPROVED'), ...Array.from({ length: 100 }, () => byMember('COMMENTED'))] });
    world.onReviewsPage = () => { world.put(7, { head: sha('b') }); };
    expect(await read()).toEqual({ kind: 'unproven' });
  });
});

describe('an answer with a gap approves nothing and refuses nothing', () => {
  beforeEach(() => { world.put(7, { reviews: [byBot('APPROVED'), byMember('COMMENTED')] }); });

  it.each<[string, Parameters<typeof answerWith>[0]]>([
    ['an error beside the data', (answer) => { answer.errors = [{ message: 'Something went wrong' }]; }],
    ['no data', (answer) => { answer.data = null; }],
    ['no repository', (answer) => { answer.data!.repository = null; }],
    ['no pull request', (answer) => { answer.data!.repository!.pullRequest = null; }],
    ['no head', (answer) => { answer.data!.repository!.pullRequest.headRefOid = null; }],
    ['no reviews', (answer) => { answer.data!.repository!.pullRequest.reviews = null; }],
    ['no word about more pages', (answer) => { delete answer.data!.repository!.pullRequest.reviews.pageInfo; }],
    ['a page cut off', (answer) => { answer.data!.repository!.pullRequest.reviews.nodes.pop(); }],
    ['an empty place in the list', (answer) => { answer.data!.repository!.pullRequest.reviews.nodes[1] = null; }],
    ['a review without its state', (answer) => { delete answer.data!.repository!.pullRequest.reviews.nodes[1].state; }],
    ['an author without a kind', (answer) => { delete answer.data!.repository!.pullRequest.reviews.nodes[0].author.__typename; }],
    ['more pages without an address', (answer) => { answer.data!.repository!.pullRequest.reviews.pageInfo = { hasNextPage: true, endCursor: null }; }],
  ])('%s', async (_what, change) => {
    answerWith(change);
    expect(await read()).toMatchObject({ kind: 'unavailable' });
  });

  it('no answer at all', async () => {
    mocks.runGh.mockRejectedValue(new Error('HTTP 502'));
    expect(await read()).toEqual({ kind: 'unavailable', error: 'GitHub reviews read failed for O/R#7: HTTP 502' });
  });

  it('an account that was deleted leaves its review without an author, and the others count', async () => {
    answerWith((answer) => { answer.data!.repository!.pullRequest.reviews.nodes[1].author = null; });
    expect(await read()).toMatchObject({ kind: 'approved' });
  });
});
