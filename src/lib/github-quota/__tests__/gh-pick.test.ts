/**
 * PAN-7439: each `pick` gives what the `--jq` program in its place gave. `gh-jq-pairs.json` holds what gh 2.108.0
 * printed for the old programs and made-up answers (against a local socket). Each `pick` is taken from the call that uses it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Options = { pick?: (json: unknown) => string };
const mocks = vi.hoisted(() => ({ runGh: vi.fn() }));
vi.mock('../run-gh.js', async (original) => ({ ...(await original<typeof import('../run-gh.js')>()), runGh: mocks.runGh }));
vi.mock('../../projects.js', async (original) => ({
  ...(await original<typeof import('../../projects.js')>()), resolveProjectFromIssueSync: () => null,
}));
vi.mock('../../tracker-utils.js', async (original) => ({
  ...(await original<typeof import('../../tracker-utils.js')>()), resolveGitHubIssue: () => ({ isGitHub: true, owner: 'o', repo: 'r', number: 5 }),
}));

import recorded from './gh-jq-pairs.json' with { type: 'json' };
import { readAuthorReplies } from '../../cloister/author-replies.js';
import { findAdvisoryFollowup } from '../../cloister/advisory-followup.js';
import { defaultGetIssueLabels } from '../../cloister/auto-merge-eligibility.js';
import { collectCheckRunFailures, listFailingCheckRunNames } from '../../cloister/ci-check-run-failures.js';
import { readDefaultBranchFailingTestChecks } from '../../cloister/ci-default-branch-tests.js';
import { fetchCodeRabbitHeadStatus, fetchCodeRabbitHeadThreads, fetchCodeRabbitReviewThreads, fetchPullRequestSettlementFacts, type GhRunner } from '../../cloister/coderabbit-ingestion.js';
import { defaultReadGitHubReviews } from '../../cloister/forge-approval-at-head.js';
import { appendPipelineEntry } from '../../cloister/pipeline-journal.js';
import { readReviewDatabaseIds } from '../../cloister/review-order.js';
import { commitIsMerged } from '../../lifecycle/close-out-holds.js';
import { closeIssue } from '../../lifecycle/close-issue.js';
import { cleanupMergedLabels } from '../../lifecycle/label-cleanup.js';
import { readIssueMrUrl } from '../../../dashboard/server/services/issue-mr-url.js';

const pairs = recorded as unknown as Record<string, { program: string; json: unknown; printed: string }>;
const HEAD = 'a'.repeat(40);

/** `gh` prints `<` in a JSON text as `\u003c`; its reader cannot tell. A plain line stays as it is. */
const lines = (text: string) => text.split('\n').filter(Boolean).map((line) => (/^[[{]/.test(line) ? JSON.parse(line) as unknown : line));

let printed: Array<{ args: string[]; text: string }>;
/** Answers by the first of `answers` whose key is in the arguments, through the `pick` of the call. */
function answers(byPart: Record<string, unknown>) {
  const answer = async (args: string[], pick?: Options['pick']) => {
    const found = Object.entries(byPart).find(([part]) => args.join(' ').includes(part));
    if (!found) throw new Error(`not answered: ${args.join(' ')}`);
    const text = pick ? pick(found[1]) : JSON.stringify(found[1]);
    if (pick) printed.push({ args, text });
    return text;
  };
  mocks.runGh.mockImplementation(async (args: string[], options: Options) => ({ stdout: await answer(args, options.pick) }));
  return answer as GhRunner;
}
/** What the call whose arguments contain `part` was given, beside what `gh --jq` printed for the same answer. */
function expectSame(name: string, part: string): void {
  const call = printed.find(({ args }) => args.join(' ').includes(part));
  expect(lines(call!.text), pairs[name]!.program).toEqual(lines(pairs[name]!.printed));
  expect(call!.args).not.toContain('--jq');
  expect(call!.args.includes('--slurp')).toBe(call!.args.includes('--paginate'));
}
const json = (name: string) => pairs[name]!.json;

beforeEach(() => {
  printed = [];
  mocks.runGh.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('pick gives the text of the old --jq', () => {
  it('in coderabbit-ingestion.ts', async () => {
    await fetchCodeRabbitReviewThreads('o/r', 7, 5, answers({ '/comments': json('review threads') }));
    expectSame('review threads', '/comments');
    for (const name of ['head status', 'head status, none']) {
      printed = [];
      await fetchCodeRabbitHeadStatus('o/r', HEAD, answers({ '/status': json(name) }));
      expectSame(name, '/status');
    }
    printed = [];
    await fetchCodeRabbitHeadThreads('o/r', 7, HEAD, answers({ '/comments': json('head threads') }));
    expectSame('head threads', '/comments');
    printed = [];
    await fetchPullRequestSettlementFacts('o/r', 7, '2026-12-01T00:00:00Z', answers({
      '/pulls/7/commits': json('later commits'), '/comments': json('replied threads'), '/commits/c': json('files of a commit'),
    }));
    expectSame('later commits', '/pulls/7/commits');
    expectSame('files of a commit', '/commits/c');
    expectSame('replied threads', '/comments');
  });

  it('in ci-check-run-failures.ts and ci-default-branch-tests.ts', async () => {
    answers({ '/check-runs': json('failing names'), '/logs': [] });
    expect(await listFailingCheckRunNames('o', 'r', 'main')).toEqual(['test', 'build (1)']);
    expectSame('failing names', '/check-runs');
    printed = [];
    const noJobs = (json('check runs') as Array<{ check_runs: Array<{ app: unknown }> }>);
    answers({ '/check-runs': noJobs, '/logs': 'a log' });
    expect((await collectCheckRunFailures('o', 'r', HEAD))!.map(({ name }) => name)).toEqual(['test', 'build (1)']);
    expectSame('check runs', '/check-runs');
    printed = [];
    answers({ 'commits?': json('shas'), '/check-runs': json('runs of a commit'), '/status': json('statuses of a commit') });
    await readDefaultBranchFailingTestChecks('o/r');
    expectSame('shas', 'commits?');
    expectSame('runs of a commit', '/check-runs');
    expectSame('statuses of a commit', '/status');
  });

  it('in author-replies.ts', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gh-pick-'));
    try {
      appendPipelineEntry(workspace, { type: 'review.verdict', issueId: 'PAN-1', source: 'test', data: { verdict: 'CHANGES_REQUESTED' } });
      const gh = answers({ '/pulls/7': json('who opened it'), '/comments': json('replies') });
      expect(await readAuthorReplies(workspace, workspace, 'x', { gh, pullRequest: async () => ({ repo: 'o/r', number: 7 }), overdeckLogins: async () => ['x'] })).not.toHaveProperty('unreadable');
      expectSame('who opened it', '/pulls/7');
      expectSame('replies', '/comments');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('in forge-approval-at-head.ts and review-order.ts', async () => {
    answers({ 'pr view': json('reviews at the head'), '/reviews': json('review ids') });
    expect([...await readReviewDatabaseIds('o/r', 7)]).toEqual([['PRR_1', 11], ['PRR_2', 12]]);
    expectSame('review ids', '/reviews');
    await defaultReadGitHubReviews('o/r', 7, async () => new Map()).catch(() => undefined);
    expectSame('reviews at the head', 'pr view');
  });

  it('in auto-merge-eligibility.ts, advisory-followup.ts, close-out-holds.ts, label-cleanup.ts and close-issue.ts', async () => {
    answers({ 'issue view': json('label names') });
    expect(await defaultGetIssueLabels('PAN-5')).toEqual(['bug', 'needs work']);
    expectSame('label names', 'issue view');
    printed = [];
    answers({ 'search/issues?q=repo%3Ao%2Fr%20is%3Aissue%20in%3Abody%20%22key%22': json('follow-up issue') });
    expect(await findAdvisoryFollowup('o', 'r', 'key')).toEqual({ number: 2, url: 'u2' });
    expectSame('follow-up issue', 'search/issues');
    printed = [];
    expect(await commitIsMerged('o/r', HEAD, answers({ 'pr list': [], '/compare/': json('commits ahead') }))).toBe(true);
    expectSame('commits ahead', '/compare/');
    const context = { issueId: 'PAN-5', projectPath: '/nowhere', github: { owner: 'o', repo: 'r', number: 5 } };
    printed = [];
    answers({ 'issue view': json('label names'), '': {} });
    await Effect.runPromise(cleanupMergedLabels(context));
    expectSame('label names', 'issue view');
    printed = [];
    answers({ '--json labels': json('label list'), '': {} });
    await Effect.runPromise(closeIssue(context, { applyLabel: true }));
    expectSame('label list', '--json labels');
  });

  it('in issue-mr-url.ts', async () => {
    answers({ 'pr view': json('pull request url') });
    expect(await readIssueMrUrl('PAN-5', '/nowhere', { derivedUrl: async () => null })).toBe('https://github.com/o/r/pull/7');
  });
});
