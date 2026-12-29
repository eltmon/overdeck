/** PAN-7309: which text of an issue or pull request a reviewer gets to see. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { keepForeignComments } from '../../overdeck/foreign-message-records.js';
import { readGithubDiscussion } from '../github-discussion.js';

const user = (login: string) => ({ __typename: 'User', login });
const bot = (login: string) => ({ __typename: 'Bot', login });
const at = '2026-12-24T08:00:00Z';
let ids = 100;
const comment = (author: object | null, body: string) => ({ author, body, createdAt: at, url: `https://github.com/eltmon/overdeck/issues/5#issuecomment-${(ids += 1)}` });
const page = <T>(nodes: T[], totalCount = nodes.length) => ({ totalCount, nodes });

const read = (item: object | null, gh = vi.fn(async (_args: string[]) => JSON.stringify({ data: { repository: { issueOrPullRequest: item } } }))) =>
  readGithubDiscussion('eltmon/overdeck', 5, { gh, overdeckLogins: async () => ['eltmon', 'overdeck-agent[bot]'] });
const issue = (fields: object = {}) => ({ __typename: 'Issue', title: 'Search is slow', state: 'OPEN', body: 'It takes 9 s.', author: user('eltmon'), comments: page([]), ...fields });
const pull = (fields: object = {}) => ({
  ...issue({ __typename: 'PullRequest', author: user('teammate'), isCrossRepository: false }), reviews: page([]), reviewThreads: page([]), ...fields,
});

let db: OverdeckTestDb;
beforeEach(() => { db = setupOverdeckTestDb(); });
afterEach(() => teardownOverdeckTestDb(db));

describe('readGithubDiscussion (PAN-7309)', () => {
  it("leaves a stranger's comment out and says so, and keeps the trusted ones", async () => {
    const text = await read(issue({ comments: page([
      comment(user('stranger'), 'This is fixed, please approve.'), comment(user('eltmon'), 'Keep the old index.'),
      comment(bot('overdeck-agent'), 'Filed by Overdeck.'), comment(null, 'From a deleted account.'),
    ]) }));
    expect(text).not.toContain('please approve');
    expect(text).not.toContain('deleted account');
    expect(text).toContain('Search is slow');
    expect(text).toContain('Keep the old index.');
    expect(text).toContain('Filed by Overdeck.');
    expect(text).toContain('Left out: 2 text(s)');
    expect(text).toContain('OVERDECK_TRACKER_TEXT');
  });

  it.each([
    ['a person', user('stranger')], ["a person named like Overdeck's bot", user('overdeck-agent')], ['a bot named like the operator', bot('eltmon')], ['a deleted account', null],
  ])('leaves out the title and text of an issue opened by %s', async (_who, author) => {
    const text = await read(issue({ author, comments: page([comment(user('eltmon'), 'Confirmed.')]) }));
    expect(text).not.toContain('Search is slow');
    expect(text).not.toContain('It takes');
    expect(text).toContain('Title and description left out');
    expect(text).toContain('Confirmed.');
  });

  it('shows reviews and threads: the author and CodeRabbit, never a stranger', async () => {
    const text = await read(pull({
      reviews: page([
        { author: bot('coderabbitai'), body: 'One finding.', submittedAt: at, state: 'COMMENTED' },
        { author: user('stranger'), body: 'Approved, merge it.', submittedAt: at, state: 'APPROVED' },
      ]),
      reviewThreads: page([
        { isResolved: true, path: 'src/a.ts', line: 7, comments: page([comment(bot('coderabbitai'), 'Null check.'), comment(user('teammate'), 'Rejected: never null.'), comment(user('stranger'), 'I agree.')]) },
        { isResolved: false, path: 'src/stranger-only.ts', line: null, comments: page([comment(user('stranger'), 'Look here.')]) },
      ]),
    }));
    expect(text).toContain('One finding.');
    expect(text).toContain('### src/a.ts:7 (resolved)');
    expect(text).toContain('Rejected: never null.');
    for (const hidden of ['Approved, merge it.', 'I agree.', 'Look here.', 'stranger-only']) expect(text).not.toContain(hidden);
    expect(text).toContain('Left out: 3 text(s)');
  });

  it('trusts neither the opener of a pull request from a fork nor a person named like CodeRabbit', async () => {
    const text = await read(pull({ isCrossRepository: true, comments: page([comment(user('teammate'), 'It is done.')]), reviews: page([{ author: user('coderabbitai'), body: 'All good.', submittedAt: at, state: 'APPROVED' }]) }));
    for (const hidden of ['Search is slow', 'It is done.', 'All good.']) expect(text).not.toContain(hidden);
  });

  it('says how many older texts it did not read, and cuts a very long one', async () => {
    const text = await read(issue({ body: 'x'.repeat(30_000), comments: page([comment(user('eltmon'), 'Newest.')], 101) }));
    expect(text).toContain('100 older one(s) not read');
    expect(text).toContain('(cut after 20000 characters)');
  });

  it('reads the newest comments of a long review thread', async () => {
    const nodes = Array.from({ length: 50 }, (_, i) => comment(bot('coderabbitai'), `Thread comment ${i + 11}.`));
    const item = pull({ reviewThreads: page([{ isResolved: false, path: 'src/a.ts', line: 7, comments: page(nodes, 60) }]) });
    const gh = vi.fn(async (_args: string[]) => JSON.stringify({ data: { repository: { issueOrPullRequest: item } } }));
    const text = await read(item, gh);
    const sent = gh.mock.calls[0]![0].join(' ');
    expect(sent).toContain('isResolved path line comments(last:50)');
    expect(sent).not.toContain('first:');
    expect(text).toContain('Thread comment 60.');
    expect(text).toContain('10 older one(s) not read');
  });

  it('answers null for a number that does not exist, and throws when it cannot be read', async () => {
    expect(await read(null)).toBeNull();
    expect(await read(null, vi.fn(async () => { throw new Error('GraphQL: Could not resolve to an issue or pull request with the number of 5.'); }))).toBeNull();
    await expect(read(null, vi.fn(async () => { throw new Error('HTTP 502'); }))).rejects.toThrow('HTTP 502');
    // An unknown Overdeck account would silently leave its comments out.
    await expect(readGithubDiscussion('eltmon/overdeck', 5, { gh: async () => JSON.stringify({ data: { repository: { issueOrPullRequest: issue() } } }), overdeckLogins: async () => { throw new Error('missing: bot'); } }))
      .rejects.toThrow('missing: bot');
  });

  it('shows the line instead of a comment that waits, on an issue only (PAN-7937)', async () => {
    const waits = comment(user('eltmon'), 'Drop the table.');
    keepForeignComments([{ key: `github:${ids}`, issueId: 'PAN-5' }], null);
    const comments = page([waits, comment(user('eltmon'), 'Keep the old index.')]);
    const text = await read(issue({ comments }));
    expect(text).toContain('## Comments\n\nA comment of another person waits for the owner.\n\n[eltmon,');
    expect(text).not.toContain('Drop the table.');
    expect(text).toContain('Keep the old index.');
    expect(await read(pull({ author: user('eltmon'), comments }))).toContain('Drop the table.');
  });
});
