/**
 * PAN-7442: what the pipeline gather needs to know about the issues of many
 * repositories, asked in one GraphQL request with one alias per repository.
 *
 * This module builds the query, follows the pages and reads the answer. Who is
 * asked, and how long an answer holds, is decided in `pipeline-membership-batch.ts`.
 *
 * An answer is complete or it is an error, never a shortened list: a missing
 * issue would be read as closed. So any error at a repository's alias, also at
 * a later page, makes that repository an `Error`, and only that one.
 */
import { EPIC_LABEL } from './backlog/pickup.js';
import { STALE_PIPELINE_LABELS } from './cloister/label-reconciler.js';
import { limitRefusedUntil } from './github-quota/second-try.js';
import { staysLocalRepository } from './projects/stays-local.js';

/** Every label a gather reads. */
export const PIPELINE_LABELS: readonly string[] = [...STALE_PIPELINE_LABELS, 'ready', EPIC_LABEL];

export interface OpenIssue { number: number; labels: string[] }
export interface ChangedIssue extends OpenIssue { state: 'open' | 'closed' }

export interface RepositoryQuestion {
  /** `owner/name`. */
  repository: string;
  /** Issues changed at or after this (ms); null: all open issues. */
  since: number | null;
  /** Also every issue, open or closed, with a pipeline label. */
  labelled: boolean;
}

export interface RepositoryAnswer {
  /** Taken before the first request left (ms). */
  readAt: number;
  /** Null when `issues` are all open ones, which may be so although changes were asked for. */
  since: number | null;
  issues: ChangedIssue[];
  /** `updatedAt` of the newest issue of the repository; null when it has none. */
  newestChange: string | null;
  openCount: number;
  labelled?: ChangedIssue[];
  /** What changed while its pages were read is in it already. */
  hasLateChanges?: true;
  /** Branches of every pull request merged since then; null: every merge there is. A fork's are left out. */
  merged: { heads: string[]; since: number | null };
}

export type MembershipGraphql = (query: string) => Promise<{ data: unknown; errors: unknown }>;

/** Rows on one page. */
export const PAGE = 100;
/** Issue lists in one request. */
export const MAX_LISTS = 20;

const ISSUES_FRAGMENT = `
fragment I on IssueConnection{pageInfo{hasNextPage endCursor} nodes{number state labels(first:100){nodes{name}}}}`;

type ListName = 'issues' | 'labelled';

function issueList(name: ListName, { since }: RepositoryQuestion, after?: string): string {
  const page = `first:${PAGE}${after === undefined ? '' : `,after:${JSON.stringify(after)}`}`;
  const oldestFirst = (field: string): string => `orderBy:{field:${field},direction:ASC}`;
  if (name === 'labelled') return `labelled:issues(${page},labels:${JSON.stringify(PIPELINE_LABELS)},${oldestFirst('CREATED_AT')}){...I}`;
  return since === null
    ? `issues:issues(states:OPEN,${page},${oldestFirst('CREATED_AT')}){totalCount ...I}`
    : `issues:issues(${page},filterBy:{since:${JSON.stringify(new Date(since).toISOString())}},${oldestFirst('UPDATED_AT')}){totalCount ...I}`;
}

function firstPages(question: RepositoryQuestion): string {
  return [
    'newest:issues(first:1,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{updatedAt}}',
    'count:issues(states:OPEN){totalCount}',
    issueList('issues', question),
    ...(question.labelled ? [issueList('labelled', question)] : []),
    // PAN-8021: the pull requests of a project that stays on this computer are never asked for.
    ...(staysLocalRepository(question.repository) ? [] : [`merged:pullRequests(states:MERGED,first:${PAGE},orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage} nodes{headRefName updatedAt isCrossRepository}}`]),
  ].join(' ');
}

/** One line per repository, as in `pulseQuery`. */
function queryOf(parts: ReadonlyArray<{ repository: string; body: string }>): string {
  const aliases = parts.map(({ repository, body }, index) => {
    const [owner, name] = repository.split('/');
    return `r${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${body}}`;
  });
  return `query Membership{rateLimit{cost remaining resetAt limit}\n${aliases.join('\n')}}${ISSUES_FRAGMENT}`;
}

interface RawIssue { number: number; state: string; labels?: { nodes?: Array<{ name: string } | null> | null } | null }
interface RawIssues { totalCount?: number; pageInfo?: { hasNextPage: boolean; endCursor: string | null }; nodes?: Array<RawIssue | null> | null }
interface RawRepository {
  newest?: { nodes?: Array<{ updatedAt: string } | null> | null } | null;
  count?: { totalCount?: number } | null;
  issues?: RawIssues | null;
  labelled?: RawIssues | null;
  merged?: { pageInfo?: { hasNextPage: boolean }; nodes?: Array<{ headRefName: string; updatedAt: string; isCrossRepository: boolean } | null> | null } | null;
}
interface GraphqlError { path?: unknown; message?: unknown }

const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

/** Sends one request; per part the repository's fields, or why GitHub did not give all of them. */
async function send(parts: ReadonlyArray<{ repository: string; body: string }>, graphql: MembershipGraphql): Promise<Array<RawRepository | Error>> {
  const { data, errors } = await graphql(queryOf(parts));
  const failures = (Array.isArray(errors) ? errors : []) as GraphqlError[];
  const messageOf = (error: GraphqlError | undefined): string => (typeof error?.message === 'string' ? error.message : 'GitHub did not answer for this repository');
  if (data === null || typeof data !== 'object') throw new Error(`pipeline membership got no data: ${messageOf(failures[0])}`);
  return parts.map(({ repository }, index) => {
    const failure = failures.find(({ path }) => Array.isArray(path) && path[0] === `r${index}`);
    const raw = (data as Record<string, RawRepository | null | undefined>)[`r${index}`];
    return raw && !failure ? raw : new Error(`${repository}: ${messageOf(failure)}`);
  });
}

/** A row that is missing without an error would make the list short. */
function rowsOf<T>(connection: { nodes?: Array<T | null> | null } | null | undefined, what: string): T[] {
  const nodes = connection?.nodes;
  if (!Array.isArray(nodes) || nodes.some((node) => node === null)) throw new Error(`GitHub's answer lacks ${what}`);
  return nodes as T[];
}

function totalOf(connection: { totalCount?: number } | null | undefined, what: string): number {
  if (typeof connection?.totalCount !== 'number') throw new Error(`GitHub's answer lacks ${what}`);
  return connection.totalCount;
}

/** One list while its pages come in. */
class IssuePages {
  /** The page to ask for next; undefined at the end. */
  next: string | undefined;
  readonly #byNumber = new Map<number, ChangedIssue>();

  constructor(readonly name: ListName, first: RawIssues | null | undefined) {
    this.add(first);
  }

  add(page: RawIssues | null | undefined): void {
    // An issue that changes while the pages are read comes again at the end; the later row is the newer one.
    for (const { number, state, labels } of rowsOf(page, 'issues')) {
      this.#byNumber.set(number, { number, state: state === 'OPEN' ? 'open' : 'closed', labels: rowsOf(labels, 'labels').map((label) => label.name) });
    }
    const { hasNextPage, endCursor } = page?.pageInfo ?? {};
    if (typeof hasNextPage !== 'boolean' || (hasNextPage && (!endCursor || endCursor === this.next))) throw new Error('GitHub did not say where the next page starts');
    this.next = hasNextPage ? endCursor! : undefined;
  }

  get issues(): ChangedIssue[] {
    return [...this.#byNumber.values()];
  }
}

function mergedOf({ merged }: RawRepository, repository: string): RepositoryAnswer['merged'] {
  if (merged === undefined && staysLocalRepository(repository)) return { heads: [], since: null };
  const rows = rowsOf(merged, 'merged pull requests');
  const oldest = rows.at(-1);
  return {
    // A fork's branch name says nothing about an issue (PAN-6285).
    heads: rows.filter((row) => !row.isCrossRepository).map((row) => row.headRefName),
    since: merged?.pageInfo?.hasNextPage === false || !oldest ? null : Date.parse(oldest.updatedAt),
  };
}

/** The read of one repository's lists, page by page. */
interface Reading {
  /** What is really read: all open ones when that is fewer pages. */
  as: RepositoryQuestion;
  /** Before its first request left (ms). */
  readAt: number;
  first: RawRepository | null;
  lists: IssuePages[] | null;
  /** Some of its pages are from an earlier try. */
  wasCutOff?: boolean;
}

/**
 * Reads that the limit for looks cut off, by repository. The next question for the same goes on at the page where it
 * stopped: from page one again, a long list would never end while each page needs a place (PAN-7499).
 */
const cutOff = new Map<string, Reading & { question: RepositoryQuestion }>();
/** The clock of this machine may be ahead of GitHub's. */
const OVERLAP_MS = 5 * 60_000;

export function resetCutOffReadsForTests(): void {
  cutOff.clear();
}

function isCutOff({ repository, since, labelled }: RepositoryQuestion): boolean {
  const reading = cutOff.get(repository.toLowerCase());
  return reading !== undefined && reading.question.since === since && reading.question.labelled === labelled;
}

/** Takes it out: a second question that leaves meanwhile reads for itself, or both would turn the same pages. */
function takeCutOff(question: RepositoryQuestion): Reading | null {
  if (!isCutOff(question)) return null;
  const key = question.repository.toLowerCase();
  const reading = cutOff.get(key)!;
  cutOff.delete(key);
  return { ...reading, wasCutOff: reading.lists !== null };
}

/** The answer of one repository, after the pages behind the first. */
async function complete(question: RepositoryQuestion, reading: Reading, graphql: MembershipGraphql): Promise<RepositoryAnswer> {
  try {
    await readPages(question, reading, graphql);
    return reading.wasCutOff ? await withChangesSince(answerOf(reading), question.repository, graphql) : answerOf(reading);
  } catch (error) {
    if (limitRefusedUntil(error) !== null) cutOff.set(question.repository.toLowerCase(), { ...reading, question });
    throw error;
  }
}

/** After `readPages`. */
function answerOf({ as, readAt, first, lists }: Reading): RepositoryAnswer {
  return {
    readAt, since: as.since, issues: lists![0]!.issues, openCount: totalOf(first!.count, 'the open count'),
    newestChange: rowsOf(first!.newest, 'the newest issue')[0]?.updatedAt ?? null,
    ...(lists![1] ? { labelled: lists![1].issues } : {}),
    merged: mergedOf(first!, as.repository),
  };
}

async function askOne(asked: RepositoryQuestion, body: string, graphql: MembershipGraphql): Promise<RawRepository> {
  const [raw] = await send([{ repository: asked.repository, body }], graphql);
  if (raw instanceof Error) throw raw;
  return raw!;
}

async function readPages(question: RepositoryQuestion, reading: Reading, graphql: MembershipGraphql): Promise<void> {
  if (reading.lists === null) {
    const total = reading.first && totalOf(reading.first.issues, 'the number of issues');
    if (question.since !== null && total !== null && total > PAGE && total > totalOf(reading.first!.count, 'the open count')) {
      // All open ones are fewer pages. The labelled closed ones would be missing then, so they are read too.
      reading.as = { repository: question.repository, since: null, labelled: true };
      reading.first = null;
    }
    if (reading.first === null) {
      reading.readAt = Date.now();
      reading.first = await askOne(reading.as, firstPages(reading.as), graphql);
    }
    totalOf(reading.first.issues, 'the number of issues');
    reading.lists = [new IssuePages('issues', reading.first.issues), ...(reading.as.labelled ? [new IssuePages('labelled', reading.first.labelled)] : [])];
  }
  for (;;) {
    const unfinished = reading.lists.filter((list) => list.next !== undefined);
    if (unfinished.length === 0) return;
    const page = await askOne(reading.as, unfinished.map((list) => issueList(list.name, reading.as, list.next)).join(' '), graphql);
    for (const list of unfinished) list.add(page[list.name]);
  }
}

/** A read that was cut off took minutes, so what changed meanwhile is asked for at its end. */
async function withChangesSince(answer: RepositoryAnswer, repository: string, graphql: MembershipGraphql): Promise<RepositoryAnswer> {
  const as = { repository, since: answer.readAt - OVERLAP_MS, labelled: false };
  const reading: Reading = { as, readAt: Date.now(), first: await askOne(as, firstPages(as), graphql), lists: null };
  await readPages(as, reading, graphql);
  const late = answerOf(reading);
  // So much changed that all open ones were read again.
  if (late.since === null) return late;
  const issues = new Map(answer.issues.map((issue) => [issue.number, issue]));
  const labelled = answer.labelled && new Map(answer.labelled.map((issue) => [issue.number, issue]));
  for (const issue of late.issues) {
    if (answer.since === null && issue.state === 'closed') issues.delete(issue.number);
    else issues.set(issue.number, issue);
    if (issue.labels.some((label) => PIPELINE_LABELS.includes(label.toLowerCase()))) labelled?.set(issue.number, issue);
    else labelled?.delete(issue.number);
  }
  return { ...late, since: answer.since, issues: [...issues.values()], ...(labelled ? { labelled: [...labelled.values()] } : {}), hasLateChanges: true };
}

function requestsOf(questions: readonly RepositoryQuestion[]): RepositoryQuestion[][] {
  const requests: RepositoryQuestion[][] = [];
  let lists = Infinity;
  for (const question of questions) {
    const own = question.labelled ? 2 : 1;
    if (lists + own > MAX_LISTS) {
      requests.push([]);
      lists = 0;
    }
    requests.at(-1)!.push(question);
    lists += own;
  }
  return requests;
}

/**
 * Per repository (lower-case `owner/name`) its answer, or why it is unknown.
 * Throws when a request for the first pages failed as a whole.
 */
export async function askMembership(questions: readonly RepositoryQuestion[], graphql: MembershipGraphql): Promise<Map<string, RepositoryAnswer | Error>> {
  const readAt = Date.now();
  const firsts: Array<{ question: RepositoryQuestion; raw: RawRepository | Reading | Error }> = [];
  // The others first: when their request is refused, a read that was cut off is still there for the next time.
  for (const request of requestsOf(questions.filter((question) => !isCutOff(question)))) {
    const answers = await send(request.map((question) => ({ repository: question.repository, body: firstPages(question) })), graphql);
    firsts.push(...request.map((question, index) => ({ question, raw: answers[index]! })));
  }
  const asked = new Set(firsts.map(({ question }) => question));
  // One that another question took meanwhile is read from page one.
  for (const question of questions) if (!asked.has(question)) firsts.push({ question, raw: takeCutOff(question) ?? { as: question, readAt, first: null, lists: null } });
  const result = new Map<string, RepositoryAnswer | Error>();
  for (const { question, raw } of firsts) {
    const reading = raw instanceof Error || 'as' in raw ? raw : { as: question, readAt, first: raw, lists: null };
    const answer = reading instanceof Error ? reading : await complete(question, reading, graphql).catch(asError);
    result.set(question.repository.toLowerCase(), answer);
  }
  return result;
}
