/**
 * `gh pr|issue view|list … --json …` and `gh run list … --json …` without a `gh` process, for the dashboard server
 * and the Deacon (PAN-7439). Beside `gh-api-fetch.ts`, whose door, token and limits it uses.
 *
 * The answer is the JSON that gh 2.108 prints; `gh-json-read.test.ts` holds pairs recorded from it. Any option, field
 * or form that is not listed here gives null, and `gh` runs. One difference is meant: `gh` stops at 100 files, commits
 * or labels of a pull request, and this reads all.
 */
import { ghSender, TooLongError, type GhApiFetchDeps, type GhReadOptions, type GhSend } from './gh-api-fetch.js';

type Nullable<T> = T | null | undefined;
/**
 * What GitHub gives for one object: the fields that the code reads. The selection that asked for the object says which
 * of them it has; the others are only passed on.
 */
interface Raw {
  [field: string]: unknown;
  id?: string | number;
  name?: string | null;
  number?: number;
  author?: RawUser | null;
  description?: string | null;
  minimizedReason?: string | null;
  reactionGroups?: Array<{ users: { totalCount: number } }> | null;
  requestedReviewer?: { __typename: string; login?: string; name?: string; slug?: string; organization?: { login: string } } | null;
  commit?: { oid?: string; authors?: { nodes: Array<{ name?: string | null; email?: string | null; user?: RawUser | null }> } } | null;
  statusCheckRollup?: { nodes: Array<{ commit: { statusCheckRollup: { contexts: Page } | null } }> };
}
interface RawUser { id?: string; login?: string; name?: string | null }
interface RawCheck {
  __typename?: string;
  name?: string; status?: string; conclusion?: string | null; startedAt?: string | null; completedAt?: string | null; detailsUrl?: string | null;
  checkSuite?: { workflowRun?: { workflow?: { name?: string } | null } | null } | null;
  context?: string; state?: string; targetUrl?: string | null; createdAt?: string | null;
}
interface RawRun { id: number; name: string | null; workflow_id: number; head_sha: string; status: string; conclusion: string | null }
interface Page { nodes: Raw[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
interface Answer { repository?: Raw | null; search?: Page }
/** One object as `gh` prints it. */
type Row = Record<string, unknown>;

const PAGE_ROWS = 100;
/** More pages than this in one list: something is wrong, so it is an error and not a short list. */
const PAGES_MAX = 100;
const PAGE_INFO = 'pageInfo{hasNextPage endCursor}';
/** How `gh` prints a time that GitHub does not have, in a check. */
const NO_TIME = '0001-01-01T00:00:00Z';

export const CHECK_FIELDS = '__typename ...on StatusContext{context state targetUrl createdAt}'
  + ' ...on CheckRun{name status conclusion startedAt completedAt detailsUrl checkSuite{workflowRun{workflow{name}}}}';

export interface GhCheck {
  __typename: string; name?: string; workflowName?: string; status?: string; conclusion?: string; detailsUrl?: string;
  context?: string; state?: string; targetUrl?: string; startedAt: string; completedAt?: string;
}

/** One row of `statusCheckRollup`, from `CHECK_FIELDS`. */
export function checkRow(raw: RawCheck): GhCheck {
  return raw.__typename === 'CheckRun'
    ? {
      __typename: 'CheckRun', name: raw.name, workflowName: raw.checkSuite?.workflowRun?.workflow?.name ?? '', status: raw.status,
      conclusion: raw.conclusion ?? '', startedAt: raw.startedAt ?? NO_TIME, completedAt: raw.completedAt ?? NO_TIME, detailsUrl: raw.detailsUrl ?? '',
    }
    : { __typename: raw.__typename ?? '', context: raw.context, state: raw.state, targetUrl: raw.targetUrl ?? '', startedAt: raw.createdAt ?? NO_TIME };
}

const loginOnly = (author: Nullable<RawUser>) => ({ login: author?.login ?? '' });
const reactions = (groups: Raw['reactionGroups']) => (groups ?? []).filter((group) => group.users.totalCount > 0);

/** `gh` knows a bot by its missing user id. */
function authorOf(author: RawUser | null): Row {
  return author?.id
    ? { id: author.id, is_bot: false, login: author.login, name: author.name ?? '' }
    : { is_bot: true, login: `app/${author?.login ?? ''}` };
}

/** `gh` prints people and teams, and leaves a requested bot out. */
function reviewerRow({ requestedReviewer: who }: Raw): Row[] {
  if (who?.__typename === 'Team') return [{ __typename: 'Team', name: who.name, slug: `${who.organization?.login}/${who.slug}` }];
  return who?.__typename === 'User' ? [{ __typename: 'User', login: who.login }] : [];
}

/** A list inside an object. `ask` gets the arguments of the page, `page` finds it in the answer. */
interface Connection { ask: (args: string) => string; page: (node: Raw) => Page | null | undefined; rows: (raw: Raw) => unknown[] }

function connection(name: string, fields: string, row: (raw: Raw) => unknown = (raw) => raw): Connection {
  return { ask: (args) => `${name}(${args}){nodes{${fields}} ${PAGE_INFO}}`, page: (node) => node[name] as Page, rows: (raw) => [row(raw)] };
}

const COMMENTS = connection(
  'comments',
  'id author{login} authorAssociation body createdAt includesCreatedEdit isMinimized minimizedReason reactionGroups{content users{totalCount}} url viewerDidAuthor',
  (raw) => ({ ...raw, author: loginOnly(raw.author), minimizedReason: raw.minimizedReason ?? '', reactionGroups: reactions(raw.reactionGroups) }),
);
const LABELS = connection('labels', 'id name description color', (raw) => ({ ...raw, description: raw.description ?? '' }));

const CONNECTIONS: Readonly<Record<'pr' | 'issue', Readonly<Record<string, Connection>>>> = {
  issue: { comments: COMMENTS, labels: LABELS },
  pr: {
    comments: COMMENTS,
    labels: LABELS,
    files: connection('files', 'path additions deletions changeType'),
    reviews: connection(
      'reviews',
      'id author{login} authorAssociation body submittedAt state commit{oid} reactionGroups{content users{totalCount}}',
      (raw) => ({ ...raw, author: loginOnly(raw.author), includesCreatedEdit: false, reactionGroups: reactions(raw.reactionGroups), commit: { oid: raw.commit?.oid ?? '' } }),
    ),
    commits: connection('commits', 'commit{oid messageHeadline messageBody committedDate authoredDate authors(first:100){nodes{name email user{id login}}}}', ({ commit }) => ({
      ...commit,
      authors: (commit?.authors?.nodes ?? []).map(({ name, email, user }) => ({ email: email ?? '', id: user?.id ?? '', login: user?.login ?? '', name: name ?? '' })),
    })),
    reviewRequests: {
      ...connection('reviewRequests', 'requestedReviewer{__typename ...on User{login} ...on Team{organization{login} name slug}}'),
      rows: reviewerRow,
    },
    statusCheckRollup: {
      ask: (args) => `statusCheckRollup:commits(last:1){nodes{commit{statusCheckRollup{contexts(${args}){nodes{${CHECK_FIELDS}} ${PAGE_INFO}}}}}}`,
      page: (node) => node.statusCheckRollup?.nodes[0]?.commit.statusCheckRollup?.contexts,
      rows: (raw) => [checkRow(raw as RawCheck)],
    },
  },
};

const same = (value: unknown) => value;
const SHARED: Readonly<Record<string, (value: never) => unknown>> = {
  number: same, title: same, url: same, state: same, body: same, createdAt: same, updatedAt: same, closedAt: same,
};
/** The plain fields, and what `gh` makes of each. */
const PLAIN: Readonly<Record<'pr' | 'issue', Readonly<Record<string, (value: never) => unknown>>>> = {
  issue: SHARED,
  pr: {
    ...SHARED,
    isDraft: same, baseRefName: same, headRefName: same, headRefOid: same, mergeable: same, mergeStateStatus: same,
    isCrossRepository: same, additions: same, deletions: same, changedFiles: same, mergedAt: same, mergeCommit: same,
    reviewDecision: (value: string | null) => value ?? '',
    author: authorOf,
  },
};
const SELECTION: Readonly<Record<string, string>> = { mergeCommit: 'mergeCommit{oid}', author: 'author{login ...on User{id name}}' };

type Kind = 'pr' | 'issue';

interface JsonRead {
  kind: Kind | 'run';
  owner: string;
  repo: string;
  fields: string[];
  /** Of `view`. */
  number?: number;
  options: ReadonlyMap<string, string>;
}

const LIST_OPTIONS: Readonly<Record<JsonRead['kind'], readonly string[]>> = {
  pr: ['--head', '--base', '--state', '--limit', '--search'],
  issue: ['--state', '--label', '--limit', '--search'],
  run: ['--branch', '--status', '--limit'],
};
const RUN_FIELDS = ['databaseId', 'name', 'workflowName', 'headSha', 'status', 'conclusion'];

/** The question that `gh <args>` asks, or null when `gh` itself must run. */
export function parseGhJsonRead(args: readonly string[]): JsonRead | null {
  const [kind, verb, ...rest] = args;
  if (kind !== 'pr' && kind !== 'issue' && kind !== 'run') return null;
  if (verb !== 'list' && (verb !== 'view' || kind === 'run')) return null;
  const known = ['--repo', '--json', ...(verb === 'list' ? LIST_OPTIONS[kind] : [])];
  const options = new Map<string, string>();
  let number: number | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    const value = rest[i + 1];
    if (verb === 'view' && number === undefined && /^\d+$/.test(arg)) number = Number(arg);
    else if (!known.includes(arg) || value === undefined || options.has(arg)) return null;
    else { options.set(arg, value); i += 1; }
  }
  if (verb === 'view' && number === undefined) return null;
  const [, owner, repo] = /^(?:github\.com\/)?([\w.-]+)\/([\w.-]+)$/.exec(options.get('--repo') ?? '') ?? [];
  const fields = (options.get('--json') ?? '').split(',');
  if (!owner || !repo || !fields.every((field) => (kind === 'run' ? RUN_FIELDS.includes(field) : Object.hasOwn(PLAIN[kind], field) || Object.hasOwn(CONNECTIONS[kind], field)))) return null;
  if (!/^[1-9]\d*$/.test(options.get('--limit') ?? '1')) return null;
  return { kind, owner, repo, fields, ...(number === undefined ? {} : { number }), options };
}

/** What a view gives when `gh` must run after all: a certificate that only `gh` trusts. */
class LeaveToGh extends Error {}

type Ask = (query: string, variables?: Record<string, unknown>) => Promise<Answer>;

function asker(send: GhSend): Ask {
  return async (query, variables = {}) => {
    const text = await send({ path: 'graphql', accept: 'application/vnd.github+json', allPages: false, body: JSON.stringify({ query, variables }), command: true });
    if (text === null) throw new LeaveToGh();
    return (JSON.parse(text) as { data: Answer }).data;
  };
}

/** The selection of one row: `number` too, because the further pages of a row are asked by it. */
function selectionOf(kind: Kind, fields: readonly string[]): string {
  return [...new Set(['number', ...fields])]
    .map((field) => CONNECTIONS[kind][field]?.ask(`first:${PAGE_ROWS}`) ?? SELECTION[field] ?? field).join(' ');
}

/** `gh issue view` also shows a pull request. */
function objectOf(kind: Kind, number: number, selection: string): string {
  return kind === 'pr'
    ? `pullRequest(number:${number}){${selection}}`
    : `issue:issueOrPullRequest(number:${number}){...on Issue{${selection}} ...on PullRequest{${selection}}}`;
}

async function askObject(read: JsonRead, kind: Kind, number: number, selection: string, ask: Ask): Promise<Raw> {
  const { repository } = await ask(`query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){${objectOf(kind, number, selection)}}}`, { owner: read.owner, repo: read.repo });
  const node = (kind === 'pr' ? repository?.pullRequest : repository?.issue) as Raw | null | undefined;
  if (!node) throw new Error(`GitHub did not answer for ${read.owner}/${read.repo}#${number}`);
  return node;
}

/** One object as `gh` prints it, with every page of its lists. */
async function rowOf(read: JsonRead, kind: Kind, node: Raw, ask: Ask): Promise<Row> {
  const row: Row = {};
  for (const field of read.fields) {
    const list = CONNECTIONS[kind][field];
    if (!list) {
      row[field] = PLAIN[kind][field]!(node[field] as never);
      continue;
    }
    if (field === 'statusCheckRollup' && node.statusCheckRollup?.nodes.length === 0) {
      row[field] = null;
      continue;
    }
    const rows: unknown[] = [];
    let page = list.page(node);
    for (let pages = 1; page; pages += 1) {
      rows.push(...page.nodes.flatMap(list.rows));
      if (!page.pageInfo.hasNextPage) break;
      if (pages >= PAGES_MAX) throw new Error(`${read.owner}/${read.repo}#${node.number} has too many ${field}`);
      const more = await askObject(read, kind, node.number!, list.ask(`first:${PAGE_ROWS} after:${JSON.stringify(page.pageInfo.endCursor)}`), ask);
      page = list.page(more);
      if (!page) throw new Error(`GitHub did not give all ${field} of ${read.owner}/${read.repo}#${node.number}`);
    }
    row[field] = rows;
  }
  return row;
}

const STATES: Readonly<Record<Kind, Readonly<Record<string, { states: string; search: string }>>>> = {
  pr: {
    open: { states: 'OPEN', search: 'state:open ' }, closed: { states: 'CLOSED,MERGED', search: 'state:closed ' },
    merged: { states: 'MERGED', search: 'is:merged ' }, all: { states: 'OPEN,CLOSED,MERGED', search: '' },
  },
  issue: { open: { states: 'OPEN', search: 'state:open ' }, closed: { states: 'CLOSED', search: 'state:closed ' }, all: { states: 'OPEN,CLOSED', search: '' } },
};

/** The query of one page of a list, or null when `gh` must build it. */
function listQuery(read: JsonRead, kind: Kind): { query: string; variables: Record<string, unknown>; page: (data: Answer) => Page } | null {
  const { owner, repo, options } = read;
  const state = STATES[kind][options.get('--state') ?? 'open'];
  if (!state) return null;
  const [search, label, head, base] = ['--search', '--label', '--head', '--base'].map((name) => options.get(name));
  const selection = selectionOf(kind, read.fields);
  // `gh` asks the search for a label too.
  if (search !== undefined || label !== undefined) {
    if (head !== undefined || base !== undefined || search?.trim() === '' || !/^[\w.-]*$/.test(label ?? '')) return null;
    const text = `${search === undefined ? '' : `( ${search} ) `}${kind === 'pr' ? '' : label ? `label:${label} ` : ''}`
      + (kind === 'pr' && options.get('--state') === 'merged' ? `is:merged repo:${owner}/${repo} type:pr` : `repo:${owner}/${repo} ${state.search}type:${kind}`);
    return {
      query: `query($text:String!,$first:Int!,$after:String){search(type:ISSUE_ADVANCED,query:$text,first:$first,after:$after){nodes{...on ${kind === 'pr' ? 'PullRequest' : 'Issue'}{${selection}}} ${PAGE_INFO}}}`,
      variables: { text },
      page: (data) => data.search as Page,
    };
  }
  const list = kind === 'pr' ? 'pullRequests' : 'issues';
  const branches = kind === 'pr' ? ',headRefName:$head,baseRefName:$base' : '';
  return {
    query: `query($owner:String!,$repo:String!,$first:Int!,$after:String${kind === 'pr' ? ',$head:String,$base:String' : ''}){repository(owner:$owner,name:$repo){hasIssuesEnabled `
      + `${list}(states:[${state.states}]${branches},first:$first,after:$after,orderBy:{field:CREATED_AT,direction:DESC}){nodes{${selection}} ${PAGE_INFO}}}}`,
    variables: { owner, repo, ...(kind === 'pr' ? { head: head ?? null, base: base ?? null } : {}) },
    page: ({ repository }) => {
      if (kind === 'issue' && !repository?.hasIssuesEnabled) throw new Error(`the '${owner}/${repo}' repository has disabled issues`);
      return repository?.[list] as Page;
    },
  };
}

const limitOf = (read: JsonRead): number => Number(read.options.get('--limit') ?? (read.kind === 'run' ? 20 : 30));

async function readList(read: JsonRead, kind: Kind, ask: Ask): Promise<Row[] | null> {
  const list = listQuery(read, kind);
  if (!list) return null;
  const rows: Row[] = [];
  const limit = limitOf(read);
  for (let after: string | null = null; ;) {
    const page = list.page(await ask(list.query, { ...list.variables, first: Math.min(PAGE_ROWS, limit - rows.length), after }));
    for (const node of page.nodes) rows.push(await rowOf(read, kind, node, ask));
    if (!page.pageInfo.hasNextPage || rows.length >= limit) return rows;
    after = page.pageInfo.endCursor;
  }
}

async function getJson(send: GhSend, path: string): Promise<Record<string, unknown>> {
  const text = await send({ path, accept: 'application/vnd.github+json', allPages: false, command: true });
  if (text === null) throw new LeaveToGh();
  return JSON.parse(text) as Record<string, unknown>;
}

/** Every row of a REST list, up to `limit`. */
async function restRows<T>(send: GhSend, path: string, name: string, limit: number): Promise<T[]> {
  const rows: T[] = [];
  const size = Math.min(PAGE_ROWS, limit);
  for (let page = 1; rows.length < limit; page += 1) {
    const part = (await getJson(send, `${path}per_page=${size}&page=${page}`))[name] as T[];
    rows.push(...part);
    if (part.length < size) break;
  }
  return rows.slice(0, limit);
}

async function readRuns(read: JsonRead, send: GhSend): Promise<Row[]> {
  const root = `repos/${read.owner}/${read.repo}/actions`;
  const filters = (['branch', 'status'] as const).flatMap((name) => (read.options.has(`--${name}`) ? [`${name}=${encodeURIComponent(read.options.get(`--${name}`)!)}&`] : []));
  const runs = await restRows<RawRun>(send, `${root}/runs?${filters.join('')}exclude_pull_requests=true&`, 'workflow_runs', limitOf(read));
  const names = new Map<number, string>();
  if (read.fields.includes('workflowName') && runs.length > 0) {
    for (const workflow of await restRows<{ id: number; name: string }>(send, `${root}/workflows?`, 'workflows', PAGE_ROWS * PAGES_MAX)) names.set(workflow.id, workflow.name);
    // A deleted workflow: `gh` asks for it by its id.
    if (runs.some((run) => !names.has(run.workflow_id))) throw new LeaveToGh();
  }
  return runs.map((run) => {
    const all: Row = { databaseId: run.id, name: run.name ?? '', workflowName: names.get(run.workflow_id), headSha: run.head_sha, status: run.status, conclusion: run.conclusion ?? '' };
    return Object.fromEntries(read.fields.map((field) => [field, all[field]]));
  });
}

/** The stdout of `gh <args>` without starting it, or null when `gh` must run. Fails as `gh` would. */
export async function readGhJson(args: readonly string[], options: GhReadOptions, deps: GhApiFetchDeps = {}): Promise<string | null> {
  const read = parseGhJsonRead(args);
  if (!read) return null;
  // What GitHub sends is longer than what `gh` prints from it.
  const send = await ghSender({ ...options, maxBuffer: options.maxBuffer * 4 }, deps);
  if (send === null) return null;
  const ask = asker(send);
  const { kind, number } = read;
  try {
    const answer = kind === 'run' ? await readRuns(read, send)
      : number === undefined ? await readList(read, kind, ask)
        : await rowOf(read, kind, await askObject(read, kind, number, selectionOf(kind, read.fields), ask), ask);
    if (answer === null) return null;
    const text = `${JSON.stringify(answer)}\n`;
    if (Buffer.byteLength(text) > options.maxBuffer) throw new TooLongError();
    return text;
  } catch (error) {
    if (error instanceof LeaveToGh) return null;
    throw error;
  }
}
