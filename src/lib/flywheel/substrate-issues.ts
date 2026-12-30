/**
 * The tickets with the label `substrate-improvement`, for the statistics of the
 * Flywheel page (`substrate-stats.ts`).
 *
 * PAN-7600: they are kept over a restart and given out at once. For an hour
 * nothing is asked. After that one question, behind the page, brings those that
 * changed since. All are read the first time, for a wider time window, and once
 * a day: a label that was taken off shows in no change. In a start, that read
 * waits (PAN-7637). Without an answer the kept ones stay.
 */
import { rememberCallers } from '../call-site.js';
import { githubGraphqlPartial, type GitHubGraphqlPartial } from '../github-quota/graphql-partial.js';
import { limitRefusedUntil } from '../github-quota/second-try.js';
import type { KeptAnswers } from '../kept-answers.js';
import { isDeliberate } from '../network/network-call.js';
import { gitHubRepoForListing } from '../overdeck/github-listing-repos.js';
import { findProjectByPath } from '../projects.js';
import { hasOwnTicketsRepository, ticketsNameOf } from '../projects/issues-repo.js';

const SUBSTRATE_LABEL = 'substrate-improvement';
export const SUBSTRATE_ASK_MS = 60 * 60_000;
export const SUBSTRATE_READ_ALL_MS = 24 * 60 * 60_000;
/** A start has enough to ask: the daily read waits this long, and the question for the changes takes its place. */
export const SUBSTRATE_READ_ALL_AFTER_START_MS = 10 * 60_000;
/** After a failed question the next one waits this long. */
export const SUBSTRATE_RETRY_MS = 5 * 60_000;
/** The clock of this machine may be ahead of GitHub's. */
const OVERLAP_MS = 5 * 60_000;
const MAX_PAGES = 20;

export interface SubstrateIssue {
  number: number;
  title: string;
  createdAt: string;
  closedAt: string | null;
  labels: readonly string[];
}

/** `since`: all that were created from then on are in it. `allAt`: when all of them were read. */
interface State { since: number; asOf: number; allAt: number; issues: SubstrateIssue[] }

const states = new Map<string, State>();
/** `since`: how far back the answer will reach. */
const running = new Map<string, { since: number; answer: Promise<State> }>();
const retryAt = new Map<string, number>();
/** The limit for looks refused the last question. The page of a person asks itself then (PAN-7668). */
const refused = new Set<string>();
let kept: Pick<KeptAnswers<unknown>, 'get' | 'set'> | null = null;
const MARK = 'issues';
const keptKey = (repo: string): string => `substrate:${repo}`;

/** Only the primary dashboard calls this. */
export function keepSubstrateIssues(next: typeof kept): void {
  kept = next;
}

export function resetSubstrateIssuesForTests(): void {
  states.clear();
  running.clear();
  retryAt.clear();
  refused.clear();
}

interface RawIssue { number: number; title: string; createdAt: string; closedAt: string | null; labels: { nodes: Array<{ name: string }> } }
interface IssuePage { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: RawIssue[] }
interface RawPage { repository?: { issues?: IssuePage | null } | null }

const issueOf = ({ labels, ...issue }: RawIssue): SubstrateIssue => ({ ...issue, labels: labels.nodes.map(({ name }) => name) });

/** The tickets with the label, page by page: those that changed since a time, or the newest ones until `isEnough`. */
async function ask(repo: string, changedSince: number | null, isEnough: (last: SubstrateIssue) => boolean): Promise<SubstrateIssue[]> {
  const [owner, name] = repo.split('/');
  const found: SubstrateIssue[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer: GitHubGraphqlPartial<RawPage> = await githubGraphqlPartial<RawPage>(
      `query($owner:String!,$name:String!,$label:String!,$after:String,$since:DateTime){rateLimit{cost remaining limit resetAt} repository(owner:$owner,name:$name){`
      + `issues(first:100,after:$after,labels:[$label],filterBy:{since:$since},orderBy:{field:${changedSince === null ? 'CREATED_AT' : 'UPDATED_AT'},direction:DESC}){`
      + 'pageInfo{hasNextPage endCursor} nodes{number title createdAt closedAt labels(first:30){nodes{name}}}}}}',
      { owner, name, label: SUBSTRATE_LABEL, after, since: changedSince === null ? null : new Date(changedSince).toISOString() }, { caller: 'ui' },
    );
    const issues: IssuePage | null | undefined = answer.data.repository?.issues;
    if (!issues) throw new Error(answer.errors[0]?.message ?? `GitHub did not list the tickets of ${repo}`);
    found.push(...issues.nodes.map(issueOf));
    const last = found.at(-1);
    if (!issues.pageInfo.hasNextPage || !last || isEnough(last)) return found;
    after = issues.pageInfo.endCursor;
  }
  return found;
}

const isReadAllDue = ({ allAt }: State): boolean => Date.now() - allAt >= SUBSTRATE_READ_ALL_MS && process.uptime() * 1_000 >= SUBSTRATE_READ_ALL_AFTER_START_MS;

async function read(repo: string, before: State | undefined, since: number): Promise<State> {
  const now = Date.now();
  if (before && before.since <= since && !isReadAllDue(before)) {
    const changed = await ask(repo, before.asOf - OVERLAP_MS, () => false);
    const names = new Set(changed.map(({ number }) => number));
    return { ...before, asOf: now, issues: [...changed, ...before.issues.filter(({ number }) => !names.has(number))] };
  }
  // As far back as was asked for before, moved on with the time.
  const from = before ? Math.min(since, before.since + (now - before.allAt)) : since;
  const issues = await ask(repo, null, (last) => Date.parse(last.createdAt) < from);
  return { since: from, asOf: now, allAt: now, issues: issues.filter(({ createdAt }) => Date.parse(createdAt) >= from) };
}

function readOnce(repo: string, before: State | undefined, since: number): Promise<State> {
  const same = running.get(repo);
  // A wider window that is asked for meanwhile gets a read of its own.
  if (same && same.since <= since) {
    return !isDeliberate() ? same.answer : same.answer.catch((error: unknown) => {
      if (limitRefusedUntil(error) === null) throw error;
      return readOnce(repo, states.get(repo), since);
    });
  }
  const next = rememberCallers(() => read(repo, before, since)).then((state) => {
    const now = states.get(repo);
    // A wider one that began meanwhile was faster.
    if (now !== before && now && now.since < state.since) return state;
    states.set(repo, state);
    retryAt.delete(repo);
    refused.delete(repo);
    kept?.set(keptKey(repo), MARK, state);
    return state;
  }, (error: unknown) => {
    retryAt.set(repo, Date.now() + SUBSTRATE_RETRY_MS);
    if (limitRefusedUntil(error) === null) refused.delete(repo);
    else refused.add(repo);
    throw error;
  }).finally(() => { if (running.get(repo)?.answer === next) running.delete(repo); });
  running.set(repo, { since: Math.min(since, before?.since ?? since), answer: next });
  return next;
}

function isState(value: unknown): value is State {
  const { since, asOf, allAt, issues } = (value ?? {}) as Partial<State>;
  return [since, asOf, allAt].every((at) => typeof at === 'number') && Array.isArray(issues);
}

/** Those created at or after `since`, and when GitHub last said so. Rejects only when nothing is known and GitHub does not answer. */
export async function listSubstrateIssues(projectPath: string, since: Date): Promise<{ issues: readonly SubstrateIssue[]; asOf: number }> {
  const project = findProjectByPath(projectPath);
  const repo = (project && hasOwnTicketsRepository(project) ? ticketsNameOf(project) : await gitHubRepoForListing(projectPath))?.toLowerCase();
  if (!repo) return { issues: [], asOf: Date.now() };
  let state = states.get(repo);
  if (!state) {
    const saved = kept?.get(keptKey(repo), MARK)?.value;
    if (isState(saved)) states.set(repo, state = saved);
  }
  if (!state || state.since > since.getTime()) {
    const answer = await readOnce(repo, state, since.getTime());
    return { issues: answer.issues, asOf: answer.asOf };
  }
  const isDue = Date.now() - state.asOf >= SUBSTRATE_ASK_MS || isReadAllDue(state);
  // The page does not wait for it: its next refresh has the new ones.
  if (isDue && (Date.now() >= (retryAt.get(repo) ?? 0) || (refused.has(repo) && isDeliberate()))) void readOnce(repo, state, since.getTime()).catch(() => undefined);
  return { issues: state.issues, asOf: state.asOf };
}
