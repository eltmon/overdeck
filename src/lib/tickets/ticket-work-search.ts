import { withConcurrencyLimit } from '../concurrency.js';
import { parseTicketKey, textNamesTicket } from './ticket-key.js';
import type { ProjectConfig } from '../projects.js';

export type TicketMatchField = 'branch' | 'title' | 'body' | 'commit';

export interface TicketCandidatePr {
  number: number;
  url: string;
  title: string;
  body: string;
  state: 'open' | 'merged' | 'closed';
  headRef: string;
  headSha: string;
  baseRef: string;
  isCrossRepository: boolean;
  commitMessages: string[];
  /** The forge reported more than 100 commits; only the first 100 are in `commitMessages`. */
  commitsTruncated: boolean;
}

export interface TicketSearchPage {
  prs: TicketCandidatePr[];
  /** The forge had more matches than it returned (D-8). */
  truncated: boolean;
}

export interface TicketSourceCallOptions {
  /** Milliseconds this call may take; each exec inside uses it as its own timeout (NFR-1). */
  timeoutMs: number;
  /** GitLab: do not read commit messages (PAN-7137 D-14). */
  skipCommitReads?: boolean;
}

export interface TicketWorkSource {
  projectKey: string;
  repoKey: string;
  forge: 'github' | 'gitlab';
  repository: string;
  candidatePullRequests(key: string, opts: TicketSourceCallOptions): Promise<TicketSearchPage>;
  /** PRs or MRs whose head branch is one of `branches`, in any state. Keyed by branch. */
  pullRequestsForBranches(
    branches: string[],
    opts: TicketSourceCallOptions,
  ): Promise<Map<string, TicketCandidatePr[]>>;
  remoteBranches(opts: TicketSourceCallOptions): Promise<string[]>;
  /** The checkout this source reads. */
  repoPath?: string;
  /** Present when the forge can look for several keys in one search. */
  joinedSearch?: { maxKeys: number; search(keys: readonly string[], opts: TicketSourceCallOptions): Promise<TicketSearchPage> };
}

export interface TicketPrMatch {
  number: number;
  url: string;
  title: string;
  state: 'open' | 'merged' | 'closed';
  headRef: string;
  headSha: string;
  baseRef: string;
  isCrossRepository: boolean;
  matchedBy: TicketMatchField[];
}

export interface TicketSourceWork {
  projectKey: string;
  repoKey: string;
  forge: 'github' | 'gitlab';
  repository: string;
  prs: TicketPrMatch[];
  branchesWithoutPr: string[];
  truncated: boolean;
  error?: string;
}

export type TicketHome = { projectKey: string } | { error: string };

export interface TicketWorkResult {
  key: string;
  home: TicketHome;
  commitMessageScope: 'candidate-prs';
  projects: TicketSourceWork[];
}

export interface TicketWorkDeps {
  sources: () => Promise<TicketWorkSource[]>;
  projects: () => Promise<Array<{ key: string; config: Pick<ProjectConfig, 'issue_prefix' | 'issue_prefixes'> }>>;
  /** Defaults: 4 and 20_000. Tests may lower them. */
  concurrency?: number;
  sourceBudgetMs?: number;
  now?: () => number;
}

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_SOURCE_BUDGET_MS = 20_000;

function errorMessageFor(err: unknown): string {
  const stderr = err && typeof err === 'object' && 'stderr' in err ? (err as { stderr?: unknown }).stderr : undefined;
  // An empty stderr (e.g. ENOENT: `gh`/`git` itself missing) carries nothing useful; fall back to message.
  const raw =
    typeof stderr === 'string' && stderr.trim().length > 0
      ? stderr
      : err instanceof Error
        ? err.message
        : String(err);
  const firstLine = raw.split('\n').find((line) => line.trim().length > 0) ?? raw;
  return firstLine.slice(0, 200);
}

export function ticketHomeFor(
  prefix: string,
  projects: Array<{ key: string; config: Pick<ProjectConfig, 'issue_prefix' | 'issue_prefixes'> }>,
): TicketHome {
  const claimants: string[] = [];
  for (const { key, config } of projects) {
    const single = config.issue_prefix?.toUpperCase();
    const multi = config.issue_prefixes?.some((p) => p.toUpperCase() === prefix) ?? false;
    const derived = !single && !config.issue_prefixes && key.toUpperCase().replace(/-/g, '') === prefix;
    if (single === prefix || multi || derived) claimants.push(key);
  }
  if (claimants.length === 1) return { projectKey: claimants[0]! };
  if (claimants.length === 0) return { error: `No registered project owns the prefix ${prefix}` };
  return { error: `The prefix ${prefix} is claimed by ${claimants.join(', ')}` };
}

async function searchSource(
  source: TicketWorkSource,
  key: string,
  remaining: () => number,
): Promise<Omit<TicketSourceWork, 'projectKey' | 'repoKey' | 'forge' | 'repository'>> {
  const [page, branches] = await Promise.all([
    source.candidatePullRequests(key, { timeoutMs: remaining() }),
    source.remoteBranches({ timeoutMs: remaining() }),
  ]);

  const matching = branches.filter((b) => textNamesTicket(b, key)).sort();
  const branchTruncated = matching.length > 50;
  const matchingCapped = matching.slice(0, 50);

  const seenHeads = new Set(page.prs.filter((pr) => !pr.isCrossRepository).map((pr) => pr.headRef));
  const lookup = matchingCapped.filter((b) => !seenHeads.has(b));
  const byBranch = lookup.length > 0 ? await source.pullRequestsForBranches(lookup, { timeoutMs: remaining() }) : new Map<string, TicketCandidatePr[]>();

  const byNumber = new Map<number, TicketCandidatePr>();
  for (const pr of page.prs) {
    if (!byNumber.has(pr.number)) byNumber.set(pr.number, pr);
  }
  for (const prs of byBranch.values()) {
    for (const pr of prs) {
      if (!byNumber.has(pr.number)) byNumber.set(pr.number, pr);
    }
  }

  const matches: TicketPrMatch[] = [];
  let anyCommitsTruncated = false;
  for (const pr of byNumber.values()) {
    const matchedBy: TicketMatchField[] = [];
    if (textNamesTicket(pr.headRef, key)) matchedBy.push('branch');
    if (textNamesTicket(pr.title, key)) matchedBy.push('title');
    if (textNamesTicket(pr.body, key)) matchedBy.push('body');
    if (pr.commitMessages.some((m) => textNamesTicket(m, key))) matchedBy.push('commit');
    if (matchedBy.length === 0) continue;
    if (pr.commitsTruncated) anyCommitsTruncated = true;
    matches.push({
      number: pr.number,
      url: pr.url,
      title: pr.title,
      state: pr.state,
      headRef: pr.headRef,
      headSha: pr.headSha,
      baseRef: pr.baseRef,
      isCrossRepository: pr.isCrossRepository,
      matchedBy,
    });
  }

  const keptNonCrossHeads = new Set(matches.filter((m) => !m.isCrossRepository).map((m) => m.headRef));
  const branchesWithoutPr = matchingCapped.filter((b) => !keptNonCrossHeads.has(b));
  matches.sort((a, b) => b.number - a.number);

  return {
    prs: matches,
    branchesWithoutPr,
    truncated: page.truncated || branchTruncated || anyCommitsTruncated,
  };
}

export async function findTicketWork(key: string, deps: TicketWorkDeps): Promise<TicketWorkResult> {
  const parsed = parseTicketKey(key);
  if (!parsed) throw new Error('Invalid ticket key');

  const now = deps.now ?? Date.now;
  const concurrency = deps.concurrency ?? DEFAULT_CONCURRENCY;
  const budget = deps.sourceBudgetMs ?? DEFAULT_SOURCE_BUDGET_MS;

  const [sources, projects] = await Promise.all([deps.sources(), deps.projects()]);
  const home = ticketHomeFor(parsed.prefix, projects);

  const tasks = sources.map((source) => async (): Promise<TicketSourceWork> => {
    const deadline = now() + budget;
    const remaining = () => {
      const left = deadline - now();
      if (left <= 0) throw new Error(`timed out after ${Math.round(budget / 1000)}s`);
      return left;
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), budget);
    });

    try {
      const outcome = await Promise.race([
        searchSource(source, parsed.key, remaining).then((result) => ({ timedOut: false as const, result })),
        timeout,
      ]);

      if (outcome.timedOut) {
        return {
          projectKey: source.projectKey,
          repoKey: source.repoKey,
          forge: source.forge,
          repository: source.repository,
          prs: [],
          branchesWithoutPr: [],
          truncated: false,
          error: `timed out after ${Math.round(budget / 1000)}s`,
        };
      }

      return {
        projectKey: source.projectKey,
        repoKey: source.repoKey,
        forge: source.forge,
        repository: source.repository,
        ...outcome.result,
      };
    } catch (err) {
      return {
        projectKey: source.projectKey,
        repoKey: source.repoKey,
        forge: source.forge,
        repository: source.repository,
        prs: [],
        branchesWithoutPr: [],
        truncated: false,
        error: errorMessageFor(err),
      };
    } finally {
      clearTimeout(timer);
    }
  });

  const rows = await withConcurrencyLimit(tasks, concurrency);

  return {
    key: parsed.key,
    home,
    commitMessageScope: 'candidate-prs',
    projects: rows,
  };
}
