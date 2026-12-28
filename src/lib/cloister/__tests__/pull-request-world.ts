/** PAN-7420: pull requests on a made-up GitHub, the local state's copy of them, and every request that is sent. */
import { vi } from 'vitest';

import { setGitHubLocalState, type GitHubLocalState, type LocalPullRequest } from '../../github-state/local-state.js';

export const sha = (letter: string) => letter.repeat(40);
export interface Check { name: string; status: string; conclusion: string | null; detailsUrl?: string }
export const ran = (name: string, conclusion = 'success', detailsUrl?: string): Check => ({ name, status: 'completed', conclusion, ...(detailsUrl ? { detailsUrl } : {}) });
export const running = (name: string): Check => ({ name, status: 'in_progress', conclusion: null });

export interface Pr {
  number: number; state: 'open' | 'closed' | 'merged'; head: string; updatedAt: string; mergeable: boolean | null; isDraft: boolean; reviewDecision: string | null; checks: Check[];
  comments: Array<{ id: string; body: string; createdAt: string; authorAssociation: string; author: { __typename: string; login: string } }>;
  reviews: Array<{ id: string; databaseId: number; state: string; submittedAt: string; authorAssociation: string; author: { __typename: string; login: string }; commit: { oid: string } }>;
}

const newPr = (number: number): Pr => ({
  number, state: 'open', head: sha('a'), updatedAt: '2026-12-26T10:00:00Z', mergeable: true, isDraft: false, reviewDecision: null, checks: [ran('test')], comments: [], reviews: [],
});

const upper = (text: string | null) => text?.toUpperCase() ?? null;
const base = (pr: Pr) => ({
  number: pr.number, title: 'PR', url: `https://github.com/O/R/pull/${pr.number}`, state: pr.state.toUpperCase(), isDraft: pr.isDraft, baseRefName: 'main', headRefName: `feature/pan-${pr.number}`,
  headRefOid: pr.head, createdAt: '2026-12-26T09:00:00Z', updatedAt: pr.updatedAt, reviewDecision: pr.reviewDecision, mergeable: pr.mergeable === null ? 'UNKNOWN' : pr.mergeable ? 'MERGEABLE' : 'CONFLICTING',
  isCrossRepository: false, author: { login: 'someone' },
});
const commit = (pr: Pr) => ({ oid: pr.head, committedDate: '2026-12-26T09:30:00Z', authoredDate: '2026-12-26T09:30:00Z' });

export class World {
  /** What GitHub has. */
  readonly github = new Map<number, Pr>();
  /** What the local state copied of it. */
  readonly local = new Map<number, LocalPullRequest>();
  readonly sent: string[] = [];
  /** Numbers GitHub cannot answer for, inside a query. */
  readonly broken = new Set<number>();
  commentTotal = 0;
  known = true;

  /** A change on GitHub that the local state has heard of. Without `over` the copy is brought up to date. */
  put(number: number, change: Partial<Pr> = {}, over: Partial<LocalPullRequest> = {}): void {
    const pr = { ...(this.github.get(number) ?? newPr(number)), ...change };
    this.github.set(number, pr);
    this.local.set(number, {
      key: { host: 'github.com', repository: 'O/R', number }, state: pr.state, isDraft: pr.isDraft, title: 'PR', headBranch: `feature/pan-${number}`, fromFork: false, headSha: pr.head, baseBranch: 'main',
      mergeable: pr.mergeable, reviewDecision: pr.reviewDecision, checksRead: true, updatedAt: pr.updatedAt, checks: 'pending', checkRows: pr.checks.map(({ detailsUrl: _, ...row }) => row), ...over,
    } as unknown as LocalPullRequest);
  }

  start(): () => void {
    const answer = <T>(value: T) => ({ value, confirmedAt: Date.now(), restored: false });
    const list = (open: boolean) => () => (this.known ? answer([...this.local.values()].filter((pr) => (pr.state === 'open') === open)) : null);
    return setGitHubLocalState({
      openPullRequests: list(true), finishedPullRequests: list(false),
      pullRequest: (_: string, number: number) => { const pr = this.local.get(number); return this.known && pr ? answer(pr) : null; }, refresh: vi.fn(async () => undefined),
    } as unknown as GitHubLocalState);
  }

  readonly graphql = async (query: string) => {
    this.sent.push('graphql');
    const data: Record<string, unknown> = {};
    const errors: Array<{ message: string; path: string[] }> = [];
    for (const [, alias, number] of query.matchAll(/(p\d+):repository\(owner:"O",name:"R"\)\{pullRequest\(number:(\d+)\)/g)) {
      const pr = this.github.get(Number(number));
      if (!pr || this.broken.has(pr.number)) {
        data[alias!] = { pullRequest: null };
        errors.push({ message: 'Something went wrong', path: [alias!, 'pullRequest'] });
        continue;
      }
      data[alias!] = { pullRequest: {
        ...base(pr), mergedAt: null, comments: { totalCount: Math.max(this.commentTotal, pr.comments.length), nodes: pr.comments },
        reviews: { totalCount: pr.reviews.length, nodes: pr.reviews.map(({ databaseId, ...review }) => ({ ...review, fullDatabaseId: String(databaseId) })) },
        commits: { nodes: [{ commit: { ...commit(pr), statusCheckRollup: { contexts: { totalCount: pr.checks.length, nodes: pr.checks.map((row) => ({
          __typename: 'CheckRun', name: row.name, status: upper(row.status), conclusion: upper(row.conclusion), detailsUrl: row.detailsUrl ?? null, startedAt: '2026-12-26T09:40:00Z', checkSuite: { workflowRun: { workflow: { name: 'CI' } } },
        })) } } } }] },
      } };
    }
    return { data, errors };
  };

  /** Called after each page of reviews, for what happens on GitHub meanwhile. */
  onReviewsPage: () => void = () => undefined;

  /** One page of 100, as the question of `forge-approval-at-head.ts` gets it. */
  private reviewsPage(args: string[]): unknown {
    const value = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    const pr = this.github.get(Number(value('number')))!;
    const from = Number(value('after') ?? 0);
    const page = {
      headRefOid: pr.head,
      reviews: {
        totalCount: pr.reviews.length, pageInfo: { hasNextPage: pr.reviews.length > from + 100, endCursor: String(from + 100) },
        nodes: pr.reviews.slice(from, from + 100).map(({ databaseId, ...review }) => ({ ...review, fullDatabaseId: String(databaseId) })),
      },
    };
    this.onReviewsPage();
    return page;
  }

  /** `gh`, as the decisions use it. */
  readonly runGh = async (args: string[]) => {
    this.sent.push(args.slice(0, 2).join(' '));
    const out = (value: unknown) => ({ stdout: typeof value === 'string' ? value : JSON.stringify(value) });
    const pr = this.github.get(Number(args[2]));
    if (args[0] === 'pr' && args[1] === 'list') {
      const number = Number(/-(\d+)$/.exec(args[args.indexOf('--head') + 1]!)![1]);
      const found = args.includes(`feature/pan-${number}`) ? this.github.get(number) : undefined;
      return out(found ? [{ number, state: found.state.toUpperCase(), mergedAt: found.state === 'merged' ? found.updatedAt : null, updatedAt: found.updatedAt, isCrossRepository: false }] : []);
    }
    if (args[0] === 'pr' && pr) return out({
      ...base(pr), mergedAt: pr.state === 'merged' ? pr.updatedAt : null, comments: pr.comments.map(({ author, ...comment }) => ({ ...comment, author: { login: author.login } })), commits: [commit(pr)],
      statusCheckRollup: pr.checks.map((row) => ({ __typename: 'CheckRun', name: row.name, status: upper(row.status), conclusion: upper(row.conclusion) ?? '', detailsUrl: row.detailsUrl ?? '', workflowName: 'CI', startedAt: '2026-12-26T09:40:00Z' })),
    });
    if (args[1] === 'user') return out({ login: 'operator', id: 7 });
    if (args[1] === 'graphql' && args.some((arg) => arg.includes('reviews('))) return out({ data: { repository: { pullRequest: this.reviewsPage(args) } } });
    if (args[1] === 'graphql') return out({ data: { nodes: [...this.github.values()].flatMap((each) => each.comments).filter(({ id }) => args.includes(`ids[]=${id}`)).map(({ id, author }) => ({ id, author })) } });
    if (/check-runs/.test(args[1]!)) return out({ check_runs: this.github.get(this.lastPage)!.checks.map((row, id) => ({ id, ...row, details_url: row.detailsUrl })) });
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  /** The pull request whose page is open: a check-runs request names only the commit. */
  lastPage = 1;
}
