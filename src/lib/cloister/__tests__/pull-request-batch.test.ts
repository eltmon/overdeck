/** PAN-7420: the batch gives what `gh pr view` and the reviews read give, so a look and a decision judge alike. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ graphql: vi.fn(), runGh: vi.fn() }));
vi.mock('../../github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: mocks.graphql }));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../github-quota/user-token.js', async (original) => ({ ...(await original<object>()), getGhUserToken: async () => 'the token of the test' }));
vi.mock('../../github-app.js', async (original) => ({
  ...(await original<typeof import('../../github-app.js')>()), isGitHubAppConfigured: () => true, appCoversRepo: async () => true, resolveAppBotLogin: async () => 'overdeck-agent[bot]',
  listPullRequestsForHead: async (_o: string, _r: string, branch: string) => JSON.parse((await mocks.runGh(['pr', 'list', '--head', branch])).stdout).map((row: { state: string }) => ({ ...row, merged: row.state === 'MERGED', state: row.state === 'OPEN' ? 'open' : 'closed', mergeCommit: null })),
}));
vi.mock('../../tracker-utils.js', async (original) => ({
  ...(await original<typeof import('../../tracker-utils.js')>()), resolveGitHubPullRequestRepo: () => ({ owner: 'O', repo: 'R' }),
}));

import { defaultReadGitHubReviews } from '../forge-approval-at-head.js';
import { readGitHubMemberPrFacts } from '../github-member-pr-facts.js';
import { gitHubPrFacts, readForgeApprovalAtHead } from '../pr-facts.js';
import { askPullRequests, PULL_REQUESTS_PER_QUERY, type PullRequestAnswer } from '../pull-request-batch.js';
import { ran, running, sha, World, type Pr } from './pull-request-world.js';

const BOT = { __typename: 'Bot', login: 'overdeck-agent' };
const STRANGER = { __typename: 'User', login: 'overdeck-agent' };
const comment = (id: string, body: string, author = BOT, createdAt = '2026-12-26T10:00:00Z') => ({ id, body, createdAt, authorAssociation: 'CONTRIBUTOR', author });
const review = (databaseId: number, state: string, author = BOT, oid = sha('a'), authorAssociation = 'CONTRIBUTOR') => ({ id: `R${databaseId}`, databaseId, state, submittedAt: '2026-12-26T10:00:00Z', authorAssociation, author, commit: { oid } });
let world: World;
const ask = (number: number) => askPullRequests([{ repository: 'O/R', number }]).then(([answer]) => answer!);

beforeEach(() => {
  world = new World();
  mocks.graphql.mockReset().mockImplementation(world.graphql);
  mocks.runGh.mockReset().mockImplementation(world.runGh);
});

describe('the same pull request, read both ways', () => {
  const kinds: Array<[string, Partial<Pr>]> = [
    ['nothing yet', {}],
    ['an approval by the bot at the head', { reviews: [review(1, 'APPROVED')] }],
    ['an approval of an older head', { reviews: [review(1, 'APPROVED', BOT, sha('b'))] }],
    ['a stranger with the name of the bot', { reviews: [review(1, 'APPROVED', STRANGER)], comments: [comment('C1', `<!-- overdeck-verdict: APPROVED sha=${sha('a')} -->`, STRANGER)] }],
    ['changes requested after an approval', { reviews: [review(1, 'APPROVED'), review(2, 'CHANGES_REQUESTED')] }],
    ['a member and the bot disagree', { reviews: [review(1, 'CHANGES_REQUESTED', { __typename: 'User', login: 'member' }, sha('a'), 'MEMBER'), review(2, 'APPROVED')] }],
    ['an approval marker at the head and a failed UAT', { comments: [comment('C1', `<!-- overdeck-verdict: APPROVED sha=${sha('a')} -->`), comment('C2', `<!-- overdeck-uat: failed sha=${sha('a')} -->`)] }],
    ['an approval marker older than the head', { comments: [comment('C1', '<!-- overdeck-verdict: APPROVED -->', BOT, '2026-12-26T09:00:00Z')] }],
    ['a marker that asks for changes', { comments: [comment('C1', '<!-- overdeck-verdict: CHANGES_REQUESTED -->')] }],
    ['checks of every kind and a conflict', { checks: [ran('test'), ran('lint', 'failure', 'https://ci.example/1'), running('build'), ran('old', 'cancelled'), ran('CodeRabbit', 'neutral')], mergeable: false }],
    ['a draft with a decision', { isDraft: true, reviewDecision: 'APPROVED', mergeable: null }],
    ['closed', { state: 'closed' }],
  ];
  it.each(kinds)('%s', async (_, change) => {
    world.put(7, change);
    const { view, reviews } = await ask(7) as PullRequestAnswer;
    const facts = await gitHubPrFacts('PAN-7', view);
    expect(world.sent.filter((request) => request !== 'api user')).toEqual(['graphql']);
    const live = await readGitHubMemberPrFacts('PAN-7', 'https://github.com/O/R/pull/7');
    expect(facts).toEqual(live);
    expect(facts.exists).toBe(true);
    expect(await readForgeApprovalAtHead(facts, async () => reviews)).toEqual(await readForgeApprovalAtHead(live, defaultReadGitHubReviews));
  });

  it('really tells them apart', async () => {
    world.put(7, { reviews: [review(1, 'APPROVED')] });
    const { view, reviews } = await ask(7) as PullRequestAnswer;
    expect(await readForgeApprovalAtHead(await gitHubPrFacts('PAN-7', view), async () => reviews)).toMatchObject({ kind: 'approved' });
  });
});

describe('askPullRequests', () => {
  it('reads one with more than a page of comments in full, as a decision does', async () => {
    world.put(7);
    world.commentTotal = 101;
    expect(await ask(7)).toMatchObject({ view: { number: 7 }, reviews: { headRefOid: sha('a') } });
    expect(world.sent).toEqual(['graphql', 'pr view', 'pr view', expect.stringMatching(/^api repos/)]);
  });

  it('gives an error for the one GitHub did not answer, and the others', async () => {
    for (const number of [1, 2, 3]) world.put(number);
    world.broken.add(2);
    const answers = await askPullRequests([1, 2, 3].map((number) => ({ repository: 'O/R', number })));
    expect(answers.map((answer) => (answer instanceof Error ? answer.message : answer.view.number))).toEqual([1, 'Something went wrong', 3]);
  });

  it('gives the error of the whole query to each, and never rejects', async () => {
    const offline = new Error('offline');
    mocks.graphql.mockRejectedValue(offline);
    expect(await askPullRequests([{ repository: 'O/R', number: 1 }, { repository: 'O/R', number: 2 }])).toEqual([offline, offline]);
  });

  it('asks 20 at a time', async () => {
    const refs = Array.from({ length: PULL_REQUESTS_PER_QUERY + 1 }, (_, i) => { world.put(i + 1); return { repository: 'O/R', number: i + 1 }; });
    expect((await askPullRequests(refs)).map((answer) => (answer as PullRequestAnswer).view.number)).toEqual(refs.map(({ number }) => number));
    expect(world.sent).toHaveLength(2);
  });
});
