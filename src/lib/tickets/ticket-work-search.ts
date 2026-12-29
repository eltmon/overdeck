import { withConcurrencyLimit } from '../concurrency.js';
import { parseTicketKey, textNamesTicket, ticketKeyPattern } from './ticket-key.js';
import { extractPrefix } from '../issue-id.js';
import { homeAmongSharers, missingHomeText } from '../issue-home-record.js';
import { prefixFacts } from '../project-tracker-type.js';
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
  author: string | null;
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
  /** The other projects that name this repository; `projectKey` named it first. */
  sharedProjectKeys?: string[];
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
  /** The member repository declares `ci: none`: a PR without checks passes. */
  ciNone?: boolean;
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
  author: string | null;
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
  projects: () => Promise<Array<{ key: string; config: PrefixOwner }>>;
  /** Defaults: 4 and 20_000. Tests may lower them. */
  concurrency?: number;
  sourceBudgetMs?: number;
  now?: () => number;
}

/** One source's answer to a search for many keys (PAN-7137). */
export interface TicketKeysSourceWork {
  projectKey: string;
  repoKey: string;
  forge: 'github' | 'gitlab';
  repository: string;
  repoPath?: string;
  /** One entry per requested key, newest PR first. */
  prsByKey: Map<string, TicketPrMatch[]>;
  /** What stopped this source early. The PRs read before it are kept. */
  error?: string;
  /** Keys whose forge search did not finish. Empty when the source completed. */
  unsearchedKeys: string[];
}

export interface TicketKeysWorkDeps {
  sources: () => Promise<TicketWorkSource[]>;
  /** Defaults: 4 and 20_000. */
  concurrency?: number;
  sourceBudgetMs?: number;
  now?: () => number;
  /**
   * PAN-7388: one search over many GitHub repositories, by "owner/name" in lower
   * case. A repository absent from the answer is searched alone.
   */
  searchTogether?: (
    repositories: readonly string[],
    keys: readonly string[],
    opts: TicketSourceCallOptions,
  ) => Promise<Map<string, TicketCandidatePr[]>>;
  /** Called once with the number of sources, then after each source. */
  onProgress?: (progress: { done: number; total: number; latest?: TicketKeysSourceWork }) => void;
}

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_SOURCE_BUDGET_MS = 20_000;
const MAX_BRANCHES_PER_KEY = 50;
const JOINT_CONCURRENCY = 2;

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

type PrefixOwner = Pick<ProjectConfig, 'path' | 'issue_prefix' | 'issue_prefixes'> & Partial<ProjectConfig>;

const factsOf = (prefix: string, projects: Array<{ key: string; config: PrefixOwner }>) =>
  prefixFacts(Object.fromEntries(projects.map(({ key, config }) => [key, config as ProjectConfig])), prefix);

const unowned = (prefix: string): TicketHome => ({ error: `No registered project owns the prefix ${prefix}` });

/** The project a ticket runs in. When several share its prefix that is its home (PAN-7807), or the refusal text without one. */
export function ticketHomeFor(issueId: string, projects: Array<{ key: string; config: PrefixOwner }>): TicketHome {
  const prefix = parseTicketKey(issueId)?.prefix ?? extractPrefix(issueId) ?? issueId;
  const facts = factsOf(prefix, projects);
  if (!facts) return unowned(prefix);
  const home = facts.claimants.length > 1 ? homeAmongSharers(issueId, facts.claimants) : facts;
  return home ? { projectKey: home.key } : { error: missingHomeText(issueId, prefix, facts.claimants.map(({ key }) => key)) };
}

/** The project whose tracker has an epic of the prefix. An epic runs nowhere, so it needs no home (PAN-7807). */
export function epicProjectFor(prefix: string, projects: Array<{ key: string; config: PrefixOwner }>): TicketHome {
  const facts = factsOf(prefix, projects);
  return facts ? { projectKey: facts.key } : unowned(prefix);
}

/** Where a PR names the key; empty when it does not. */
function matchedFields(pr: TicketCandidatePr, key: string): TicketMatchField[] {
  const pattern = ticketKeyPattern(key);
  const matchedBy: TicketMatchField[] = [];
  if (pattern.test(pr.headRef)) matchedBy.push('branch');
  if (pattern.test(pr.title)) matchedBy.push('title');
  if (pattern.test(pr.body)) matchedBy.push('body');
  if (pr.commitMessages.some((message) => pattern.test(message))) matchedBy.push('commit');
  return matchedBy;
}

function toPrMatch(pr: TicketCandidatePr, matchedBy: TicketMatchField[]): TicketPrMatch {
  return {
    number: pr.number,
    url: pr.url,
    title: pr.title,
    state: pr.state,
    headRef: pr.headRef,
    headSha: pr.headSha,
    baseRef: pr.baseRef,
    isCrossRepository: pr.isCrossRepository,
    author: pr.author,
    matchedBy,
  };
}

/** Run one source's work under its time budget. A failure or time-out is an `error`, never a rejection. */
async function withinBudget<T>(
  budget: number,
  now: () => number,
  work: (remaining: () => number) => Promise<T>,
): Promise<{ result: T } | { error: string }> {
  const timedOut = `timed out after ${Math.round(budget / 1000)}s`;
  const deadline = now() + budget;
  const remaining = () => {
    const left = deadline - now();
    if (left <= 0) throw new Error(timedOut);
    return left;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ error: string }>((resolve) => {
    timer = setTimeout(() => resolve({ error: timedOut }), budget);
  });
  try {
    return await Promise.race([work(remaining).then((result) => ({ result })), timeout]);
  } catch (err) {
    return { error: errorMessageFor(err) };
  } finally {
    clearTimeout(timer);
  }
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
  const branchTruncated = matching.length > MAX_BRANCHES_PER_KEY;
  const matchingCapped = matching.slice(0, MAX_BRANCHES_PER_KEY);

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
    const matchedBy = matchedFields(pr, key);
    if (matchedBy.length === 0) continue;
    if (pr.commitsTruncated) anyCommitsTruncated = true;
    matches.push(toPrMatch(pr, matchedBy));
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
  const home = ticketHomeFor(parsed.key, projects);

  const tasks = sources.map((source) => async (): Promise<TicketSourceWork> => {
    const outcome = await withinBudget(budget, now, (remaining) => searchSource(source, parsed.key, remaining));
    return {
      projectKey: source.projectKey,
      repoKey: source.repoKey,
      forge: source.forge,
      repository: source.repository,
      ...('error' in outcome
        ? { prs: [], branchesWithoutPr: [], truncated: false, error: outcome.error }
        : outcome.result),
    };
  });

  const rows = await withConcurrencyLimit(tasks, concurrency);

  return {
    key: parsed.key,
    home,
    commitMessageScope: 'candidate-prs',
    projects: rows,
  };
}

/** What one source has read so far. */
interface SourceRead {
  source: TicketWorkSource;
  found: Map<number, TicketCandidatePr>;
  /** The keys whose forge search finished. */
  searched: Set<string>;
}

const keepPrs = (found: Map<number, TicketCandidatePr>, prs: readonly TicketCandidatePr[]) => {
  for (const pr of prs) if (!found.has(pr.number)) found.set(pr.number, pr);
};

/**
 * PAN-7388: search all GitHub repositories together, a group of keys at a time,
 * and fill the reads it covered. What fails or does not answer in `budget` is
 * left for each source to search alone, so it never fails.
 */
async function searchJointly(
  reads: readonly SourceRead[],
  keys: readonly string[],
  searchTogether: NonNullable<TicketKeysWorkDeps['searchTogether']>,
  budget: number,
  now: () => number,
): Promise<void> {
  const joint = reads.filter((read) => read.source.forge === 'github' && read.source.joinedSearch);
  if (joint.length < 2) return;

  const repositories = joint.map((read) => read.source.repository);
  const groupSize = Math.min(...joint.map((read) => read.source.joinedSearch!.maxKeys));
  const groups = Array.from({ length: Math.ceil(keys.length / groupSize) }, (_, i) => keys.slice(i * groupSize, (i + 1) * groupSize));

  await withinBudget(budget, now, (remaining) => withConcurrencyLimit(groups.map((group) => async () => {
    try {
      const answers = await searchTogether(repositories, group, { timeoutMs: remaining() });
      for (const { source, found, searched } of joint) {
        const prs = answers.get(source.repository.toLowerCase());
        if (!prs) continue;
        keepPrs(found, prs);
        for (const key of group) searched.add(key);
      }
    } catch {
      // Each source searches this group alone.
    }
  }), JOINT_CONCURRENCY));
}

/**
 * Fill `found` with every PR of one source that may name one of `keys`, and
 * `searched` with the keys whose forge search finished. Keys already in
 * `searched` are not searched again. Both outlive a failure or a time-out, so
 * the caller keeps what was read before it.
 */
async function collectForKeys(
  source: TicketWorkSource,
  keys: readonly string[],
  remaining: () => number,
  found: Map<number, TicketCandidatePr>,
  searched: Set<string>,
): Promise<void> {
  const keep = (prs: readonly TicketCandidatePr[]) => keepPrs(found, prs);
  const searchOne = (key: string) => source.candidatePullRequests(key, { timeoutMs: remaining(), skipCommitReads: true });

  const branchesRead = source.remoteBranches({ timeoutMs: remaining() });
  // Awaited after the searches; a failure before that must not be unhandled.
  branchesRead.catch(() => {});

  const joined = source.joinedSearch;
  const groupSize = joined?.maxKeys ?? 1;
  const open = keys.filter((key) => !searched.has(key));
  for (let start = 0; start < open.length; start += groupSize) {
    const group = open.slice(start, start + groupSize);
    const page = joined ? await joined.search(group, { timeoutMs: remaining() }) : await searchOne(group[0]!);
    keep(page.prs);
    if (page.truncated && group.length > 1) {
      for (const key of group) keep((await searchOne(key)).prs);
    }
    for (const key of group) searched.add(key);
  }

  const branches = await branchesRead;
  const knownHeads = new Set([...found.values()].filter((pr) => !pr.isCrossRepository).map((pr) => pr.headRef));
  const lookup = new Set<string>();
  for (const key of keys) {
    const pattern = ticketKeyPattern(key);
    const matching = branches.filter((branch) => pattern.test(branch)).sort().slice(0, MAX_BRANCHES_PER_KEY);
    for (const branch of matching) if (!knownHeads.has(branch)) lookup.add(branch);
  }
  if (lookup.size === 0) return;
  for (const prs of (await source.pullRequestsForBranches([...lookup], { timeoutMs: remaining() })).values()) keep(prs);
}

/**
 * PAN-7137: {@link findTicketWork} for many keys. Each source reads its branches
 * once and joins as many keys in one search as its forge allows; with
 * `searchTogether`, GitHub sources also share a search (PAN-7388). A source that
 * fails or runs out of time keeps what it read, and names the keys it did not
 * reach. An invalid key throws.
 */
export async function findTicketWorkForKeys(keys: readonly string[], deps: TicketKeysWorkDeps): Promise<TicketKeysSourceWork[]> {
  const wanted = [...new Set(keys.map((key) => {
    const parsed = parseTicketKey(key);
    if (!parsed) throw new Error('Invalid ticket key');
    return parsed.key;
  }))];
  if (wanted.length === 0) return [];

  const now = deps.now ?? Date.now;
  const budget = deps.sourceBudgetMs ?? DEFAULT_SOURCE_BUDGET_MS;
  const sources = await deps.sources();
  const total = sources.length;
  let done = 0;
  deps.onProgress?.({ done, total });

  const reads: SourceRead[] = sources.map((source) => ({ source, found: new Map(), searched: new Set() }));
  if (deps.searchTogether) await searchJointly(reads, wanted, deps.searchTogether, budget, now);

  const tasks = reads.map(({ source, found, searched }) => async (): Promise<TicketKeysSourceWork> => {
    const outcome = await withinBudget(budget, now, (remaining) => collectForKeys(source, wanted, remaining, found, searched));

    const newestFirst = [...found.values()].sort((a, b) => b.number - a.number);
    const work: TicketKeysSourceWork = {
      projectKey: source.projectKey,
      repoKey: source.repoKey,
      forge: source.forge,
      repository: source.repository,
      ...(source.repoPath ? { repoPath: source.repoPath } : {}),
      prsByKey: new Map(wanted.map((key) => [key, newestFirst.flatMap((pr) => {
        const matchedBy = matchedFields(pr, key);
        return matchedBy.length > 0 ? [toPrMatch(pr, matchedBy)] : [];
      })])),
      ...('error' in outcome ? { error: outcome.error } : {}),
      unsearchedKeys: wanted.filter((key) => !searched.has(key)),
    };
    done += 1;
    deps.onProgress?.({ done, total, latest: work });
    return work;
  });

  return withConcurrencyLimit(tasks, deps.concurrency ?? DEFAULT_CONCURRENCY);
}
