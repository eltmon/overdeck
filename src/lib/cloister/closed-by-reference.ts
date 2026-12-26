/**
 * PAN-7265: open issues that a merged pull request of another issue closes by
 * reference ("Closes #7192" in the pull request of PAN-7191).
 *
 * GitHub leaves them open: the App that merges may only read issues. The
 * post-merge step labels only the issue of the pull request's branch, so the
 * automatic close-out never saw them either. This listing hands them to it; the
 * holds, the delay after the deploy and the Definition-of-Done gate then decide.
 *
 * Only a pull request whose branch names an issue of the same project counts, so
 * a registered repository that others run is never touched.
 *
 * An issue with work of its own is left out: an epic, one that is planned or
 * worked on by its label or its workspace, and one whose own branch delivered
 * the pull request (the label `verifying-on-main` decides there).
 */
import { existsSync } from 'node:fs';

import { hasEpicLabel } from '../backlog/pickup.js';
import { gitHubLocalState } from '../github-state/local-state.js';
import { trackerGaveNoAnswer } from '../tracker/missing-answer.js';
import { runGh } from '../github-quota/run-gh.js';
import { branchNamesIssue } from '../issue-pr-reference.js';
import type { ClosingPullRequestRef } from '../lifecycle/dod-closing-pr.js';
import { KeptAnswers } from '../kept-answers.js';
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { parseGitHubRepos } from '../tracker-utils.js';

export interface AutoCloseOutCandidate {
  issueId: string;
  labels: string[];
  /** GitHub's `updatedAt` of the issue when it was listed (PAN-7419). */
  updatedAt?: string;
}

/** These issues wait at least the close-out delay anyway, so they are listed less often than the labelled ones. */
export const CLOSED_BY_REFERENCE_SCAN_MS = 30 * 60_000;
/** PAN-7396: how often a repository is searched whose changes the local GitHub state does not know. */
export const UNANNOUNCED_SEARCH_MS = 6 * 60 * 60_000;
/** PAN-7419: after a start, a repository is not searched before it is known what changed there, but for no longer than this. */
export const UNKNOWN_CHANGES_WAIT_MS = 15 * 60_000;
const UNKNOWN_CHANGES_SCAN_MS = 60_000;
const MAX_PAGES = 5;
const OWN_WORK_LABELS: ReadonlySet<string> = new Set(['verifying-on-main', 'planning', 'in-planning', 'planned', 'in-progress', 'in-review']);

const QUERY = `query($search: String!, $after: String) {
  search(type: ISSUE, first: 100, after: $after, query: $search) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on Issue {
      number state updatedAt
      labels(first: 30) { nodes { name } }
      closedByPullRequestsReferences(first: 10, includeClosedPrs: true) {
        nodes { number state mergedAt headRefName repository { nameWithOwner } }
      }
    } }
  }
}`;

interface IssueNode {
  number: number;
  /** The search index can lag behind an issue that was just closed. */
  state: string;
  updatedAt?: string;
  labels: { nodes: Array<{ name: string }> };
  closedByPullRequestsReferences: { nodes: ClosingPullRequestRef[] };
}

export interface ClosedByReferenceDeps {
  repos: () => ReadonlyArray<{ owner: string; repo: string; prefix: string }>;
  gh: (args: string[]) => Promise<string>;
  hasWorkspace: (issueId: string) => boolean;
  /** Moves when an issue changes or a pull request merges. Null while that is not known yet; undefined when nobody will know. */
  changeMark: (repository: string) => string | null | undefined;
  /** The last answers, also over a restart (PAN-7419). */
  kept: Pick<KeptAnswers<AutoCloseOutCandidate[]>, 'get' | 'set'>;
}

const defaultDeps: ClosedByReferenceDeps = {
  repos: parseGitHubRepos,
  gh: async (args) => (await runGh(args, { fallbackCaller: 'close-out', timeout: 20_000, maxBuffer: 16 * 1024 * 1024 })).stdout,
  hasWorkspace: (issueId) => {
    const path = getIssueWorkspacePath(issueId);
    return path !== null && existsSync(path);
  },
  kept: new KeptAnswers<AutoCloseOutCandidate[]>('close-out-searches'),
  changeMark: (repository) => {
    const local = gitHubLocalState();
    if (!local) return undefined;
    const issues = local?.issuesChangedAt(repository);
    const main = local?.defaultBranch(repository);
    if (issues && main) return `${issues.value} ${main.value.sha}`;
    void local.refresh({ repository });
    return null;
  },
};

let lastScanAt: number | null = null;
let firstScanAt: number | null = null;
const searches = new Map<string, { at: number; mark: string | null | undefined; found: AutoCloseOutCandidate[] }>();

/** Test seam: forget when the issues were last listed. */
export function resetClosedByReferenceForTests(): void {
  lastScanAt = null;
  firstScanAt = null;
  searches.clear();
}

async function openIssuesWithPullRequests(slug: string, deps: ClosedByReferenceDeps): Promise<IssueNode[]> {
  const issues: IssueNode[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const stdout: string = await deps.gh([
      'api', 'graphql', '-f', `query=${QUERY}`, '-f', `search=repo:${slug} is:issue is:open linked:pr`,
      ...(after ? ['-f', `after=${after}`] : []),
    ]);
    const search = JSON.parse(stdout)?.data?.search;
    if (!Array.isArray(search?.nodes)) throw new Error('the issue search returned no list');
    issues.push(...search.nodes);
    if (!search.pageInfo?.hasNextPage) break;
    after = search.pageInfo.endCursor;
  }
  return issues;
}

/** An epic, or an issue that is planned or worked on by its label. */
export function hasWorkOfItsOwn(labels: readonly string[]): boolean {
  return hasEpicLabel([...labels]) || labels.some((label) => OWN_WORK_LABELS.has(label.toLowerCase()));
}

function isClosedByAnotherIssue(issue: IssueNode, prefix: string, slug: string): boolean {
  if (issue.state !== 'OPEN') return false;
  const issueId = `${prefix}-${issue.number}`;
  const namesIssue = new RegExp(`(^|[^a-z0-9])${prefix}-\\d+`, 'i');
  if (hasWorkOfItsOwn(issue.labels.nodes.map(({ name }) => name.toLowerCase()))) return false;
  const merged = issue.closedByPullRequestsReferences.nodes
    .filter((ref) => ref.state === 'MERGED' && ref.repository.nameWithOwner.toLowerCase() === slug.toLowerCase());
  return merged.some((ref) => namesIssue.test(ref.headRefName ?? '')) && !merged.some((ref) => branchNamesIssue(ref.headRefName ?? '', issueId));
}

/**
 * The issues, at most once per `CLOSED_BY_REFERENCE_SCAN_MS`; empty in between. A repository without a change is not
 * searched again (PAN-7396). One that fails gives what its last search found.
 */
export async function listClosedByReferenceIssues(now: number, overrides: Partial<ClosedByReferenceDeps> = {}): Promise<AutoCloseOutCandidate[]> {
  if (lastScanAt !== null && now - lastScanAt < CLOSED_BY_REFERENCE_SCAN_MS) return [];
  lastScanAt = now;
  firstScanAt ??= now;
  const deps: ClosedByReferenceDeps = { ...defaultDeps, ...overrides };
  const candidates: AutoCloseOutCandidate[] = [];
  const seen = new Set<string>();
  let unreachable = false;
  for (const { owner, repo, prefix } of deps.repos()) {
    const slug = `${owner}/${repo}`;
    if (seen.has(slug.toLowerCase())) continue;
    seen.add(slug.toLowerCase());
    const mark = deps.changeMark(slug);
    if (!searches.has(slug)) {
      const kept = mark ? deps.kept.get(slug, mark) : null;
      if (kept) searches.set(slug, { at: kept.at, mark, found: kept.value });
      else if (mark === null && now - firstScanAt < UNKNOWN_CHANGES_WAIT_MS) {
        lastScanAt = now - CLOSED_BY_REFERENCE_SCAN_MS + UNKNOWN_CHANGES_SCAN_MS;
        continue;
      }
    }
    const last = searches.get(slug);
    const unchanged = last && (mark && last.mark ? mark === last.mark : now - last.at < UNANNOUNCED_SEARCH_MS);
    try {
      if (!unchanged && !unreachable) {
        const found = (await openIssuesWithPullRequests(slug, deps)).filter((issue) => isClosedByAnotherIssue(issue, prefix, slug))
          .map((issue) => ({ issueId: `${prefix}-${issue.number}`, labels: issue.labels.nodes.map(({ name }) => name), ...(issue.updatedAt ? { updatedAt: issue.updatedAt } : {}) }));
        searches.set(slug, { at: now, mark, found });
        if (mark) deps.kept.set(slug, mark, found);
      }
    } catch (error) {
      if (trackerGaveNoAnswer(error)) unreachable = true;
      console.warn(`[deacon-lite] auto close-out could not list the issues of ${slug} that merged pull requests close: ${error instanceof Error ? error.message : String(error)}`);
    }
    candidates.push(...(searches.get(slug)?.found ?? []).filter(({ issueId }) => !deps.hasWorkspace(issueId)));
  }
  return candidates;
}
