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
 *
 * PAN-7496: a repository is searched as a whole about once a day, one of them at a
 * look, so that they never all come together. In between one
 * question for all repositories that changed brings the issues that changed since
 * the last look, and the pull requests that merged since with the issues they
 * close, because GitHub does not mark such an issue as changed.
 */
import { existsSync } from 'node:fs';

import { hasEpicLabel } from '../backlog/pickup.js';
import { isRepositoryDeferred } from '../github-state/deferred.js';
import { codeRepositoryOfPrefix } from '../projects/issues-repo.js';
import { isRepositoryResting } from '../projects/resting.js';
import { staysLocalRepository } from '../projects/stays-local.js';
import { trackerGaveNoAnswer } from '../tracker/missing-answer.js';
import { runGh } from '../github-quota/run-gh.js';
import { branchNamesIssue } from '../issue-pr-reference.js';
import type { ClosingPullRequestRef } from '../lifecycle/dod-closing-pr.js';
import { KeptAnswers } from '../kept-answers.js';
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { parseGitHubRepos } from '../tracker-utils.js';
import { KnowableSince, searchMark, type RepositoryMark } from './repository-mark.js';

/** PAN-7611: when GitHub closed the ticket, and the number of the merged pull request that did it. */
export interface ClosedByMerge { at: string; by: number }

export interface AutoCloseOutCandidate {
  issueId: string;
  labels: string[];
  /** The ticket is closed already, and nobody closed it by hand. */
  closed?: ClosedByMerge;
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
const WHOLE_SEARCH_MS = 24 * 60 * 60_000;
/** The clock of this machine may be ahead of GitHub's. */
const OVERLAP_MS = 5 * 60_000;
const CHANGED_PAGE = 100;
const MERGED_PAGE = 50;
const OWN_WORK_LABELS: ReadonlySet<string> = new Set(['verifying-on-main', 'planning', 'in-planning', 'planned', 'in-progress', 'in-review']);

const ISSUE_FRAGMENT = `fragment I on Issue {
  number state updatedAt repository { nameWithOwner }
  labels(first: 30) { nodes { name } }
  closedByPullRequestsReferences(first: 10, includeClosedPrs: true) {
    nodes { number state mergedAt headRefName repository { nameWithOwner } }
  }
}`;

const QUERY = `query($search: String!, $after: String) {
  search(type: ISSUE, first: 100, after: $after, query: $search) {
    pageInfo { hasNextPage endCursor }
    nodes { ...I }
  }
} ${ISSUE_FRAGMENT}`;

interface IssueNode {
  number: number;
  /** The search index can lag behind an issue that was just closed. */
  state: string;
  updatedAt?: string;
  repository?: { nameWithOwner: string };
  labels: { nodes: Array<{ name: string }> };
  closedByPullRequestsReferences: { nodes: ClosingPullRequestRef[] };
}

/** What is known of one repository. */
interface Search {
  /** Before the question left (ms). */
  at: number;
  /** When all its issues were searched last. */
  wholeAt: number;
  mark: RepositoryMark;
  found: AutoCloseOutCandidate[];
}
/** The answer says itself which mark it belongs to. */
const KEPT = 'search';

export interface ClosedByReferenceDeps {
  repos: () => ReadonlyArray<{ owner: string; repo: string; prefix: string }>;
  gh: (args: string[]) => Promise<string>;
  hasWorkspace: (issueId: string) => boolean;
  /** PAN-8020: `owner/repo` of the pull requests, when the tickets of this prefix are kept in another repository; else null. */
  codeRepository?: (prefix: string) => string | null;
  /** Moves when an issue changes or a pull request merges. Null while that is not known yet; undefined when nobody will know. */
  changeMark: (repository: string) => RepositoryMark;
  /** The last answers, also over a restart (PAN-7419). */
  kept: Pick<KeptAnswers<Search>, 'get' | 'set'>;
}

const defaultDeps: ClosedByReferenceDeps = {
  repos: parseGitHubRepos,
  gh: async (args) => (await runGh(args, { fallbackCaller: 'close-out', timeout: 20_000, maxBuffer: 16 * 1024 * 1024 })).stdout,
  hasWorkspace: (issueId) => {
    const path = getIssueWorkspacePath(issueId);
    return path !== null && existsSync(path);
  },
  codeRepository: (prefix) => {
    const code = codeRepositoryOfPrefix(prefix);
    return code && !staysLocalRepository(code) ? code : null;
  },
  kept: new KeptAnswers<Search>('close-out-searches'),
  changeMark: searchMark,
};

let lastScanAt: number | null = null;
let firstScanAt: number | null = null;
const knowableSince = new KnowableSince();
const searches = new Map<string, Search>();

/** Test seam: forget when the issues were last listed. */
export function resetClosedByReferenceForTests(): void {
  lastScanAt = null;
  firstScanAt = null;
  knowableSince.clear();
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

interface ChangedRepository {
  issues?: { pageInfo: { hasNextPage: boolean }; nodes: IssueNode[] } | null;
  merged?: { nodes: Array<{ updatedAt: string; closingIssuesReferences: { nodes: IssueNode[] } }> } | null;
}

/**
 * The issues of each repository that can have become a candidate, or stopped being one, since its last look. Null for a
 * repository whose changes do not fit on a page: it is searched as a whole.
 */
async function changedIssues(due: ReadonlyArray<{ slug: string; code: string; since: number }>, gh: ClosedByReferenceDeps['gh']): Promise<Array<IssueNode[] | null>> {
  const repository = (slug: string) => {
    const [owner, name] = slug.split('/');
    return `repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)})`;
  };
  const aliases = due.map(({ slug, code, since }, index) => {
    return `r${index}: ${repository(slug)} {
      issues(first: ${CHANGED_PAGE}, filterBy: { since: ${JSON.stringify(new Date(since).toISOString())} }, orderBy: { field: UPDATED_AT, direction: DESC }) { pageInfo { hasNextPage } nodes { ...I } }
    ${code === slug ? '' : `}\n    c${index}: ${repository(code)} {\n`}  merged: pullRequests(states: MERGED, first: ${MERGED_PAGE}, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { updatedAt closingIssuesReferences(first: 10) { nodes { ...I } } } }
    }`;
  });
  const answer = JSON.parse(await gh(['api', 'graphql', '-f', `query=query { ${aliases.join('\n')} } ${ISSUE_FRAGMENT}`]))?.data as Record<string, ChangedRepository | null> | undefined;
  return due.map(({ slug, code, since }, index) => {
    const issues = answer?.[`r${index}`]?.issues;
    const merged = answer?.[code === slug ? `r${index}` : `c${index}`]?.merged;
    if (!issues || !merged || issues.pageInfo.hasNextPage) return null;
    const oldest = merged.nodes.at(-1);
    if (merged.nodes.length === MERGED_PAGE && Date.parse(oldest!.updatedAt) >= since) return null;
    const closing = merged.nodes.filter((pr) => Date.parse(pr.updatedAt) >= since).flatMap((pr) => pr.closingIssuesReferences.nodes);
    return [...issues.nodes, ...closing].filter((issue) => issue.repository?.nameWithOwner.toLowerCase() === slug.toLowerCase());
  });
}

/** An epic, or an issue that is planned or worked on by its label. */
export function hasWorkOfItsOwn(labels: readonly string[]): boolean {
  return hasEpicLabel([...labels]) || labels.some((label) => OWN_WORK_LABELS.has(label.toLowerCase()));
}

/** `code` is the repository whose pull requests count. */
function isClosedByAnotherIssue(issue: IssueNode, prefix: string, code: string): boolean {
  if (issue.state !== 'OPEN') return false;
  const issueId = `${prefix}-${issue.number}`;
  const namesIssue = new RegExp(`(^|[^a-z0-9])${prefix}-\\d+`, 'i');
  if (hasWorkOfItsOwn(issue.labels.nodes.map(({ name }) => name.toLowerCase()))) return false;
  const merged = issue.closedByPullRequestsReferences.nodes
    .filter((ref) => ref.state === 'MERGED' && ref.repository.nameWithOwner.toLowerCase() === code.toLowerCase());
  return merged.some((ref) => namesIssue.test(ref.headRefName ?? '')) && !merged.some((ref) => branchNamesIssue(ref.headRefName ?? '', issueId));
}

const candidateOf = (issue: IssueNode, prefix: string): AutoCloseOutCandidate => ({
  issueId: `${prefix}-${issue.number}`, labels: issue.labels.nodes.map(({ name }) => name), ...(issue.updatedAt ? { updatedAt: issue.updatedAt } : {}),
});

/**
 * The issues, at most once per `CLOSED_BY_REFERENCE_SCAN_MS`; empty in between. A repository without a change is not
 * searched again (PAN-7396). One that fails gives what its last search found.
 */
export async function listClosedByReferenceIssues(now: number, overrides: Partial<ClosedByReferenceDeps> = {}): Promise<AutoCloseOutCandidate[]> {
  if (lastScanAt !== null && now - lastScanAt < CLOSED_BY_REFERENCE_SCAN_MS) return [];
  lastScanAt = now;
  const firstScan = firstScanAt ??= now;
  const deps: ClosedByReferenceDeps = { ...defaultDeps, ...overrides };
  const repositories: Array<{ slug: string; code: string; prefix: string; mark: RepositoryMark }> = [];
  const seen = new Set<string>();
  for (const { owner, repo, prefix } of deps.repos()) {
    const slug = `${owner}/${repo}`;
    if (seen.has(slug.toLowerCase())) continue;
    seen.add(slug.toLowerCase());
    const code = deps.codeRepository?.(prefix) ?? slug;
    // A merge in the code repository changes nothing in the one of the tickets.
    const marks = code === slug ? [deps.changeMark(slug)] : [deps.changeMark(slug), deps.changeMark(code)];
    const mark = marks.includes(null) ? null : marks.includes(undefined) ? undefined : marks.join(' ');
    const isDeferred = isRepositoryDeferred(slug);
    const since = knowableSince.at(slug, isDeferred, firstScan, now);
    if (!searches.has(slug)) {
      const kept = mark ? deps.kept.get(slug, KEPT)?.value : undefined;
      if (kept) searches.set(slug, kept);
      else if (mark === null && now - since < UNKNOWN_CHANGES_WAIT_MS) {
        // The turn of a deferred one can be an hour away, so it is no reason to look again soon (PAN-7683).
        if (!isDeferred) lastScanAt = now - CLOSED_BY_REFERENCE_SCAN_MS + UNKNOWN_CHANGES_SCAN_MS;
        continue;
      }
    }
    repositories.push({ slug, code, prefix, mark });
  }

  const isDue = ({ slug, mark }: { slug: string; mark: RepositoryMark }): boolean => {
    if (isRepositoryResting(slug) || isRepositoryDeferred(slug)) return false;
    const last = searches.get(slug);
    return !last || (mark && last.mark ? mark !== last.mark : now - last.at >= UNANNOUNCED_SEARCH_MS);
  };
  const note = (slug: string, search: Search) => {
    searches.set(slug, search);
    if (search.mark) deps.kept.set(slug, KEPT, search);
  };
  let unreachable = false;
  const failed = (what: string, error: unknown) => {
    if (trackerGaveNoAnswer(error)) unreachable = true;
    console.warn(`[deacon-lite] auto close-out could not list the issues of ${what} that merged pull requests close: ${error instanceof Error ? error.message : String(error)}`);
  };

  // One question for all that changed. Only the one that was searched as a whole the longest ago can be due for that again.
  const changedOnes = repositories.flatMap(({ slug, code, prefix, mark }) => {
    const last = searches.get(slug);
    return last?.mark && mark && isDue({ slug, mark }) ? [{ slug, code, prefix, mark, last, since: last.at - OVERLAP_MS }] : [];
  });
  const oldest = Math.min(...changedOnes.map(({ last }) => last.wholeAt));
  const whole = now - oldest >= WHOLE_SEARCH_MS ? changedOnes.find(({ last }) => last.wholeAt === oldest) : undefined;
  const recent = changedOnes.filter((one) => one !== whole);
  if (recent.length > 0) {
    try {
      const answers = await changedIssues(recent, deps.gh);
      for (const [index, { slug, code, prefix, mark, last }] of recent.entries()) {
        const changed = answers[index];
        if (!changed) continue;
        const touched = new Map(changed.map((issue) => [`${prefix}-${issue.number}`, issue]));
        const found = [...last.found.filter(({ issueId }) => !touched.has(issueId)),
          ...[...touched.values()].filter((issue) => isClosedByAnotherIssue(issue, prefix, code)).map((issue) => candidateOf(issue, prefix))];
        note(slug, { at: now, wholeAt: last.wholeAt, mark, found });
      }
    } catch (error) {
      failed(`${recent.length} repositories`, error);
    }
  }

  const candidates: AutoCloseOutCandidate[] = [];
  for (const { slug, code, prefix, mark } of repositories) {
    if (isDue({ slug, mark }) && !unreachable) {
      try {
        const found = (await openIssuesWithPullRequests(slug, deps)).filter((issue) => isClosedByAnotherIssue(issue, prefix, code)).map((issue) => candidateOf(issue, prefix));
        note(slug, { at: now, wholeAt: now, mark, found });
      } catch (error) {
        failed(slug, error);
      }
    }
    candidates.push(...(searches.get(slug)?.found ?? []).filter(({ issueId }) => !deps.hasWorkspace(issueId)));
  }
  return candidates;
}
