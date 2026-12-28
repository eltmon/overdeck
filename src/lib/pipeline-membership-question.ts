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
    `merged:pullRequests(states:MERGED,first:${PAGE},orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage} nodes{headRefName updatedAt isCrossRepository}}`,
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

function mergedOf({ merged }: RawRepository): RepositoryAnswer['merged'] {
  const rows = rowsOf(merged, 'merged pull requests');
  const oldest = rows.at(-1);
  return {
    // A fork's branch name says nothing about an issue (PAN-6285).
    heads: rows.filter((row) => !row.isCrossRepository).map((row) => row.headRefName),
    since: merged?.pageInfo?.hasNextPage === false || !oldest ? null : Date.parse(oldest.updatedAt),
  };
}

/** The answer of one repository, after the pages behind `first`. */
async function complete(question: RepositoryQuestion, first: RawRepository, readAt: number, graphql: MembershipGraphql): Promise<RepositoryAnswer> {
  const { repository, since, labelled } = question;
  const askOne = async (asked: RepositoryQuestion, body: string): Promise<RawRepository> => {
    const [raw] = await send([{ repository: asked.repository, body }], graphql);
    if (raw instanceof Error) throw raw;
    return raw!;
  };

  const openCount = totalOf(first.count, 'the open count');
  const total = totalOf(first.issues, 'the number of issues');
  if (since !== null && total > PAGE && total > openCount) {
    // All open ones are fewer pages. The labelled closed ones would be missing then, so they are read too.
    const all = { repository, since: null, labelled: true };
    return complete(all, await askOne(all, firstPages(all)), readAt, graphql);
  }

  const lists = [new IssuePages('issues', first.issues), ...(labelled ? [new IssuePages('labelled', first.labelled)] : [])];
  for (;;) {
    const unfinished = lists.filter((list) => list.next !== undefined);
    if (unfinished.length === 0) break;
    const page = await askOne(question, unfinished.map((list) => issueList(list.name, question, list.next)).join(' '));
    for (const list of unfinished) list.add(page[list.name]);
  }
  return {
    readAt, since, issues: lists[0]!.issues, openCount,
    newestChange: rowsOf(first.newest, 'the newest issue')[0]?.updatedAt ?? null,
    ...(lists[1] ? { labelled: lists[1].issues } : {}),
    merged: mergedOf(first),
  };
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
  const firsts: Array<{ question: RepositoryQuestion; raw: RawRepository | Error }> = [];
  for (const request of requestsOf(questions)) {
    const answers = await send(request.map((question) => ({ repository: question.repository, body: firstPages(question) })), graphql);
    firsts.push(...request.map((question, index) => ({ question, raw: answers[index]! })));
  }
  const result = new Map<string, RepositoryAnswer | Error>();
  for (const { question, raw } of firsts) {
    const answer = raw instanceof Error ? raw : await complete(question, raw, readAt, graphql).catch(asError);
    result.set(question.repository.toLowerCase(), answer);
  }
  return result;
}
