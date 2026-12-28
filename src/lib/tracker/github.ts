/**
 * GitHub Issues Tracker Adapter
 *
 * Implements IssueTracker interface for GitHub Issues.
 */

import { withCallersOf } from '../call-site.js';
import { Effect } from 'effect';
import type { Octokit } from '@octokit/rest';
import type {
  Issue,
  IssueFilters,
  IssueState,
  IssueTracker,
  IssueUpdate,
  NewIssue,
  Comment,
  TrackerType,
} from './interface.js';
import { IssueNotFoundError, TrackerAuthError } from './interface.js';
import { GitHubApiError } from '../errors.js';
import { listedChildNumbers } from '../epics/listed-children.js';
import { createMeteredOctokit } from '../github-quota/octokit-meter.js';

/**
 * Extract issue number from various formats: "300", "#300", "PAN-300"
 */
function parseIssueNumber(id: string): number {
  const match = id.match(/(\d+)$/);
  return match ? parseInt(match[1], 10) : NaN;
}

/**
 * Wrap an Octokit promise in an Effect that emits typed errors.
 *
 * Treats HTTP 404 as IssueNotFoundError; everything else becomes
 * GitHubApiError carrying the status code (or 0 for network failures).
 */
function octokitToProgram<A>(
  operation: string,
  resourceId: string,
  thunk: () => Promise<A>,
): Effect.Effect<A, IssueNotFoundError | GitHubApiError> {
  // Whoever runs the program is no longer in the stack.
  return Effect.tryPromise({
    try: withCallersOf(thunk),
    catch: (cause) => {
      const status = (cause as { status?: number } | undefined)?.status ?? 0;
      if (status === 404) {
        return new IssueNotFoundError({ id: resourceId, tracker: 'github' });
      }
      const message =
        (cause as { message?: string } | undefined)?.message ?? String(cause);
      return new GitHubApiError({ operation, status, message, cause });
    },
  });
}

/**
 * PAN-6442: labels known to exist, keyed `owner/repo/name`, so each transition
 * stops re-checking a label it already found or created. A failed create is not
 * recorded, so the next transition checks again.
 */
const confirmedGitHubLabels = new Set<string>();

export function _resetConfirmedGitHubLabelsForTests(): void {
  confirmedGitHubLabels.clear();
}

/** PAN-7137: one more than an epic read shows, so its caller can tell that more exist. */
const MAX_CHILD_ISSUES = 101;
const LISTED_CHILDREN_PER_REQUEST = 50;
const SUB_ISSUES_PER_PAGE = 100;

interface ListedChildNode {
  databaseId: number | null;
  number: number;
  title: string;
  state: string;
  stateReason: string | null;
  url: string;
  createdAt: string;
  updatedAt: string;
  author: { login: string } | null;
  assignees: { nodes: Array<{ login: string }> };
  labels: { nodes: Array<{ name: string }> };
}

type ListedChildrenData = { repository: Record<string, ListedChildNode | null> | null };

/** One alias per number. Only integers from `listedChildNumbers` reach the query text. */
function listedChildrenQuery(numbers: readonly number[]): string {
  const fields = numbers.map((number) => `    i${number}: issue(number: ${number}) { ...Child }`).join('\n');
  return `fragment Child on Issue {
  databaseId number title state stateReason url createdAt updatedAt
  author { login } assignees(first: 1) { nodes { login } } labels(first: 50) { nodes { name } }
}
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
${fields}
  }
}`;
}

/**
 * The answer inside a GraphQL error whose every part is NOT_FOUND: a listed
 * number that is a pull request or does not exist fails its own alias only.
 */
function partialListedChildren(error: unknown): ListedChildrenData | null {
  const { data, errors } = (error ?? {}) as { data?: ListedChildrenData | null; errors?: Array<{ type?: string }> };
  return data?.repository && errors?.length && errors.every((entry) => entry.type === 'NOT_FOUND') ? data : null;
}

/** A GraphQL issue in the REST shape that `normalizeIssue` reads. */
function restIssueFromListedChild(node: ListedChildNode) {
  return {
    id: node.databaseId ?? node.number,
    number: node.number,
    title: node.title,
    body: '',
    state: node.state.toLowerCase(),
    state_reason: node.stateReason?.toLowerCase() ?? null,
    labels: node.labels.nodes,
    user: node.author,
    assignee: node.assignees.nodes[0] ?? null,
    html_url: node.url,
    created_at: node.createdAt,
    updated_at: node.updatedAt,
  };
}

export class GitHubTracker implements IssueTracker {
  readonly name: TrackerType = 'github';
  private octokit: Octokit;
  private owner: string;
  private repo: string;

  constructor(token: string, owner: string, repo: string) {
    if (!token) {
      throw new TrackerAuthError({
        tracker: 'github',
        message: 'Token is required',
      });
    }
    if (!owner || !repo) {
      throw new Error('GitHub owner and repo are required');
    }

    this.octokit = createMeteredOctokit({ auth: token }, 'tracker-client');
    this.owner = owner;
    this.repo = repo;
  }

  listIssues(
    filters?: IssueFilters,
  ): Effect.Effect<Issue[], GitHubApiError> {
    const state = this.mapStateToGitHub(filters?.state);
    const requestState = filters?.includeClosed ? 'all' : state;
    const limit = filters?.limit;
    // GitHub caps per_page at 100; a `limit` below that still asks for no
    // more than it needs on the first page.
    const perPage = limit !== undefined ? Math.min(limit, 100) : 100;

    return Effect.tryPromise({
      try: async () => {
        const collected: Array<Awaited<ReturnType<typeof this.octokit.issues.listForRepo>>['data'][number]> = [];
        // `page` stays omitted on the first request so callers/tests that
        // assert the exact request shape for a single page keep matching;
        // it only appears once we know there is more to fetch.
        let page: number | undefined;
        for (;;) {
          const params: Record<string, unknown> = {
            owner: this.owner,
            repo: this.repo,
            state: requestState,
            labels: filters?.labels?.join(',') || undefined,
            assignee: filters?.assignee || undefined,
            per_page: perPage,
          };
          if (page !== undefined) params.page = page;
          // eslint-disable-next-line no-await-in-loop -- sequential pagination; each page depends on the last
          const response = await this.octokit.issues.listForRepo(params as never);
          collected.push(...response.data);
          if (limit !== undefined && collected.length >= limit) break;
          if (response.data.length < perPage) break; // short page: no more results
          page = (page ?? 1) + 1;
        }
        return limit !== undefined ? collected.slice(0, limit) : collected;
      },
      catch: (cause) => {
        const status = (cause as { status?: number } | undefined)?.status ?? 0;
        const message =
          (cause as { message?: string } | undefined)?.message ?? String(cause);
        return new GitHubApiError({ operation: 'listIssues', status, message, cause });
      },
    }).pipe(
      Effect.map((rawIssues) => {
        // Filter out pull requests (GitHub API returns both)
        const issues = rawIssues.filter((item) => !item.pull_request);
        return issues.map((issue) => this.normalizeIssue(issue));
      }),
    );
  }

  getIssue(
    id: string,
  ): Effect.Effect<Issue, IssueNotFoundError | GitHubApiError> {
    const issueNumber = parseIssueNumber(id);
    if (isNaN(issueNumber)) {
      return Effect.fail(new IssueNotFoundError({ id, tracker: 'github' }));
    }

    return octokitToProgram('getIssue', id, () =>
      this.octokit.issues.get({
        owner: this.owner,
        repo: this.repo,
        issue_number: issueNumber,
      }),
    ).pipe(Effect.map(({ data: issue }) => this.normalizeIssue(issue)));
  }

  updateIssue(
    id: string,
    update: IssueUpdate,
  ): Effect.Effect<Issue, IssueNotFoundError | GitHubApiError> {
    const issueNumber = parseIssueNumber(id);

    const updatePayload: Record<string, unknown> = {};

    if (update.title !== undefined) {
      updatePayload.title = update.title;
    }
    if (update.description !== undefined) {
      updatePayload.body = update.description;
    }
    if (update.state !== undefined) {
      updatePayload.state = update.state === 'closed' ? 'closed' : 'open';
    }
    if (update.labels !== undefined) {
      updatePayload.labels = update.labels;
    }
    if (update.assignee !== undefined) {
      updatePayload.assignees = update.assignee ? [update.assignee] : [];
    }

    return octokitToProgram('updateIssue', id, () =>
      this.octokit.issues.update({
        owner: this.owner,
        repo: this.repo,
        issue_number: issueNumber,
        ...updatePayload,
      }),
    // PAN-6442: the update response is the updated issue; no second issues.get.
    ).pipe(Effect.map(({ data: issue }) => this.normalizeIssue(issue)));
  }

  createIssue(
    newIssue: NewIssue,
  ): Effect.Effect<Issue, GitHubApiError> {
    return Effect.tryPromise({
      try: () =>
        this.octokit.issues.create({
          owner: this.owner,
          repo: this.repo,
          title: newIssue.title,
          body: newIssue.description,
          labels: newIssue.labels,
          assignees: newIssue.assignee ? [newIssue.assignee] : undefined,
        }),
      catch: (cause) => {
        const status = (cause as { status?: number } | undefined)?.status ?? 0;
        const message =
          (cause as { message?: string } | undefined)?.message ?? String(cause);
        return new GitHubApiError({ operation: 'createIssue', status, message, cause });
      },
    }).pipe(Effect.map(({ data: issue }) => this.normalizeIssue(issue)));
  }

  getComments(issueId: string): Effect.Effect<Comment[], GitHubApiError> {
    const issueNumber = parseIssueNumber(issueId);

    return Effect.tryPromise({
      try: () =>
        this.octokit.issues.listComments({
          owner: this.owner,
          repo: this.repo,
          issue_number: issueNumber,
        }),
      catch: (cause) => {
        const status = (cause as { status?: number } | undefined)?.status ?? 0;
        const message =
          (cause as { message?: string } | undefined)?.message ?? String(cause);
        return new GitHubApiError({ operation: 'getComments', status, message, cause });
      },
    }).pipe(
      Effect.map(({ data: comments }) =>
        comments.map((c) => ({
          id: String(c.id),
          issueId,
          body: c.body ?? '',
          author: c.user?.login ?? 'Unknown',
          authorAssociation: c.author_association,
          createdAt: c.created_at,
          updatedAt: c.updated_at,
        })),
      ),
    );
  }

  addComment(issueId: string, body: string): Effect.Effect<Comment, GitHubApiError> {
    const issueNumber = parseIssueNumber(issueId);

    return Effect.tryPromise({
      try: () =>
        this.octokit.issues.createComment({
          owner: this.owner,
          repo: this.repo,
          issue_number: issueNumber,
          body,
        }),
      catch: (cause) => {
        const status = (cause as { status?: number } | undefined)?.status ?? 0;
        const message =
          (cause as { message?: string } | undefined)?.message ?? String(cause);
        return new GitHubApiError({ operation: 'addComment', status, message, cause });
      },
    }).pipe(
      Effect.map(({ data: comment }) => ({
        id: String(comment.id),
        issueId,
        body: comment.body ?? '',
        author: comment.user?.login ?? 'Unknown',
        createdAt: comment.created_at,
        updatedAt: comment.updated_at,
      })),
    );
  }

  transitionIssue(
    id: string,
    state: IssueState,
  ): Effect.Effect<void, IssueNotFoundError | GitHubApiError> {
    const issueNumber = parseIssueNumber(id);
    const owner = this.owner;
    const repo = this.repo;
    const octokit = this.octokit;
    const self = this;

    const addLabels = (labels: string[]) =>
      Effect.tryPromise({
        try: () =>
          octokit.issues.addLabels({
            owner,
            repo,
            issue_number: issueNumber,
            labels,
          }),
        catch: (cause) => {
          const status = (cause as { status?: number } | undefined)?.status ?? 0;
          const message =
            (cause as { message?: string } | undefined)?.message ?? String(cause);
          return new GitHubApiError({ operation: 'addLabels', status, message, cause });
        },
      });

    const removeLabelSilent = (name: string) =>
      Effect.tryPromise({
        try: () =>
          octokit.issues.removeLabel({ owner, repo, issue_number: issueNumber, name }),
        catch: () => new GitHubApiError({
          operation: 'removeLabel',
          status: 0,
          message: 'remove failed',
        }),
      }).pipe(Effect.orElseSucceed(() => undefined));

    const ensureLabelExists = (name: string, description: string, color: string) => {
      const labelKey = `${owner}/${repo}/${name}`;
      if (confirmedGitHubLabels.has(labelKey)) return Effect.succeed(undefined);
      const confirm = () => { confirmedGitHubLabels.add(labelKey); };
      return Effect.tryPromise({
        try: () => octokit.issues.getLabel({ owner, repo, name }),
        catch: () => new GitHubApiError({
          operation: 'getLabel',
          status: 404,
          message: 'label missing',
        }),
      }).pipe(
        Effect.matchEffect({
          onFailure: () =>
            Effect.tryPromise({
              try: () =>
                octokit.issues.createLabel({
                  owner,
                  repo,
                  name,
                  description,
                  color,
                }),
              catch: () => new GitHubApiError({
                operation: 'createLabel',
                status: 0,
                message: 'create failed',
              }),
            }).pipe(Effect.map(confirm), Effect.orElseSucceed(() => undefined)),
          onSuccess: () => Effect.sync(confirm),
        }),
      );
    };

    if (state === 'in_progress') {
      return self.getIssue(id).pipe(
        Effect.flatMap((issue) => {
          const currentLabels = new Set(issue.labels ?? []);
          return ensureLabelExists('in-progress', 'In progress', '0075ca').pipe(
        Effect.flatMap(() => addLabels(['in-progress'])),
        Effect.flatMap(() => Effect.forEach(
          ['in-review', 'planned', 'in-planning', 'review-ready', 'done', 'merged', 'verifying-on-main', 'needs-close-out', 'closed-out'].filter((label) => currentLabels.has(label)),
          (label) => removeLabelSilent(label),
          { concurrency: 1 },
        )),
        Effect.asVoid,
          );
        }),
      );
    }

    if (state === 'in_review') {
      return ensureLabelExists('in-review', 'In review', 'e4e669').pipe(
        Effect.flatMap(() => addLabels(['in-review'])),
        Effect.flatMap(() => removeLabelSilent('in-progress')),
        Effect.asVoid,
      );
    }

    return self.getIssue(id).pipe(
      Effect.flatMap((issue) => {
        const labelsToRemove = ['in-progress', 'in-review'].filter((l) =>
          issue.labels?.includes(l),
        );
        return Effect.forEach(labelsToRemove, (label) => removeLabelSilent(label), {
          concurrency: 1,
        }).pipe(Effect.flatMap(() => self.updateIssue(id, { state })));
      }),
      Effect.asVoid,
    );
  }

  linkPR(issueId: string, prUrl: string): Effect.Effect<void, GitHubApiError> {
    // GitHub auto-links PRs that mention issues. Add a comment with the PR link.
    return this.addComment(issueId, `Linked Pull Request: ${prUrl}`).pipe(
      Effect.asVoid,
    );
  }

  /**
   * PAN-7137: the native sub-issues, or the issues the body lists when it names
   * more of them (the rule of `epicProgressByIssue`, so the count and the list
   * agree). Open and closed, at most 101. A child in another repository has the
   * ref `owner/repo#n`.
   */
  getChildIssues(parentId: string): Effect.Effect<Issue[], IssueNotFoundError | GitHubApiError> {
    const issueNumber = parseIssueNumber(parentId);
    if (isNaN(issueNumber)) return Effect.succeed([]);

    return octokitToProgram('getChildIssues', parentId, async () => {
      const { data: parent } = await this.octokit.issues.get({ owner: this.owner, repo: this.repo, issue_number: issueNumber });
      const native = parent.sub_issues_summary?.total ?? 0;
      const listed = listedChildNumbers(parent.body, issueNumber);
      if (listed.length > native) return this.readListedChildren(listed.slice(0, MAX_CHILD_ISSUES));
      return native > 0 ? this.readSubIssues(issueNumber) : [];
    }).pipe(
      Effect.map((rows) => rows.map((row) => ({ ...this.normalizeIssue(row), ref: this.childRef(row) }))),
    );
  }

  private async readSubIssues(issueNumber: number): Promise<any[]> {
    const rows: any[] = [];
    for (let page = 1; rows.length < MAX_CHILD_ISSUES; page++) {
      const { data } = await this.octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', {
        owner: this.owner, repo: this.repo, issue_number: issueNumber, per_page: SUB_ISSUES_PER_PAGE, page,
      });
      rows.push(...data);
      if (data.length < SUB_ISSUES_PER_PAGE) break;
    }
    return rows.slice(0, MAX_CHILD_ISSUES);
  }

  private async readListedChildren(numbers: readonly number[]): Promise<any[]> {
    const rows: any[] = [];
    for (let start = 0; start < numbers.length; start += LISTED_CHILDREN_PER_REQUEST) {
      const chunk = numbers.slice(start, start + LISTED_CHILDREN_PER_REQUEST);
      const data = await this.octokit
        .graphql<ListedChildrenData>(listedChildrenQuery(chunk), { owner: this.owner, name: this.repo })
        .catch((error: unknown) => {
          const partial = partialListedChildren(error);
          if (!partial) throw error;
          return partial;
        });
      for (const number of chunk) {
        const node = data.repository?.[`i${number}`];
        if (node) rows.push(restIssueFromListedChild(node));
      }
    }
    return rows;
  }

  /** `#12` in this repository, `owner/repo#12` in another one. A body-listed child is always in this one. */
  private childRef(row: { number: number; repository_url?: string }): string {
    const repository = row.repository_url?.split('/repos/')[1];
    return !repository || repository.toLowerCase() === `${this.owner}/${this.repo}`.toLowerCase()
      ? `#${row.number}`
      : `${repository}#${row.number}`;
  }

  private normalizeIssue(ghIssue: any): Issue {
    const labels: string[] = ghIssue.labels.map((l: any) =>
      typeof l === 'string' ? l : l.name,
    );
    return {
      id: String(ghIssue.id),
      ref: `#${ghIssue.number}`,
      title: ghIssue.title,
      description: ghIssue.body ?? '',
      state: this.mapStateFromGitHub(ghIssue.state, labels),
      // PAN-7137: a ticket closed as not planned or duplicate is cancelled, not done.
      ...(ghIssue.state === 'closed' && ['not_planned', 'duplicate'].includes(ghIssue.state_reason)
        ? { canonicalState: 'canceled' as const }
        : {}),
      labels,
      author: ghIssue.user?.login,
      assignee: ghIssue.assignee?.login,
      url: ghIssue.html_url,
      tracker: 'github',
      priority: undefined, // GitHub doesn't have priority
      dueDate: undefined, // GitHub doesn't have due dates on issues
      createdAt: ghIssue.created_at,
      updatedAt: ghIssue.updated_at,
    };
  }

  private mapStateFromGitHub(ghState: string, labels: string[] = []): IssueState {
    if (ghState === 'closed') return 'closed';
    if (labels.includes('in-progress')) return 'in_progress';
    return 'open';
  }

  private mapStateToGitHub(state?: IssueState): 'open' | 'closed' | 'all' {
    if (!state) return 'open';
    if (state === 'closed') return 'closed';
    return 'open'; // Both 'open' and 'in_progress' map to 'open'
  }
}
