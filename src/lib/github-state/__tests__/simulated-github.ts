/**
 * PAN-7396: a GitHub for tests. It answers the pulse, the reader's REST reads
 * and the questions of the pipeline gather (PAN-7442) from one world, counts every request, and can be unreachable. Requests
 * pass the real door (`networkCall`), so the breaker and the caps take part.
 *
 * It holds the ETags itself. A test that uses the real `github-rest.js` mocks
 * `commitEtags` and `forgetEtags` onto `etags`, as `reader.test.ts` does.
 *
 * `answerGraphql` and `answerRest` answer without the door and count nothing, for a test
 * that has the real doors above them (PAN-7438).
 */
import type { GitHubRestRequest, GitHubRestResult } from '../../github-quota/github-rest.js';
import { networkCall } from '../../network/network-call.js';

/** GraphQL and REST name the same check suite of a check run, as GitHub does. */
const CHECK_SUITE = 1;
export interface SimulatedCheck { id: number; name: string; status: string; conclusion: string | null }
export interface SimulatedStatus { context: string; state: 'success' | 'failure' | 'pending'; targetUrl?: string }
export interface SimulatedPr {
  number: number;
  state?: 'open' | 'closed' | 'merged';
  sha?: string;
  branch?: string;
  mergeable?: boolean | null;
  updatedAt?: string;
  reviewDecision?: string | null;
  reviewRequested?: boolean;
  fork?: boolean;
  bot?: boolean;
  /** The signed-in account opened it. */
  mine?: boolean;
  /** The repository no longer has it. */
  gone?: boolean;
}
export interface SimulatedRun { id: number; check_suite_id: number; head_sha: string; path: string; name: string; status: string; conclusion: string | null; run_attempt: number; html_url: string; created_at: string; updated_at: string }
export interface SimulatedIssue { number: number; state?: 'open' | 'closed'; labels?: string[]; updatedAt?: string }
export interface SimulatedRepository {
  prs: SimulatedPr[];
  /** When the newest issue changed; `issues` say it themselves when there are any. */
  issuesAt: string | null;
  issues?: SimulatedIssue[];
  head: { sha: string; rollup: string | null; committedAt?: string };
  /** The id of `.github/workflows` on the default branch; null without the folder, `unsaid` when GitHub does not answer it. */
  workflows?: string | null;
  /** Check runs by commit. The rollup of a commit is judged from these, advisory checks included. */
  checks: Record<string, SimulatedCheck[]>;
  /** A required status that nobody reports: GitHub rolls the commit up as expected, and has no row for it. */
  missesRequiredStatus?: boolean;
  /** Commit statuses by commit (the older API); they count in the rollup too. */
  statuses?: Record<string, SimulatedStatus[]>;
  /** Push runs of the default branch, newest first. */
  runs?: SimulatedRun[];
  /** The message GitHub answers instead of the repository. */
  unreadable: string | null;
  /** Every pulse that holds it ends with HTTP 502. */
  tooLarge?: boolean;
  /** A part of the short question, or of the one for the own part, that GitHub does not answer. */
  leftOut?: 'newest' | 'openCount' | 'finished' | 'mine' | 'branches' | undefined;
}
export interface SimulatedRequest { at: number; kind: 'graphql' | 'rest'; path: string; repositories: string[]; status: number; etag?: string | undefined }

const DEFAULT_TIME = '2026-12-25T11:00:00Z';

export class SimulatedGitHub {
  readonly repositories = new Map<string, SimulatedRepository>();
  /** Every request that reached the network, answered or not. */
  readonly requests: SimulatedRequest[] = [];
  /** No connection can be made. */
  down = false;
  /** Fails a request that would have been answered. */
  fail: ((request: SimulatedRequest) => Error | null) | null = null;
  /** A pulse about more repositories gets half an answer, and the error of GitHub's limit for one question. */
  limitAt = Infinity;
  perPage = 100;
  inFlight = 0;
  mostInFlight = 0;

  constructor(readonly etags: Map<string, string> = new Map()) {}

  add(name: string, repository: Partial<SimulatedRepository> = {}): SimulatedRepository {
    const added = { prs: [], issuesAt: DEFAULT_TIME, head: { sha: 'main-1', rollup: 'SUCCESS' }, checks: {}, unreadable: null, ...repository };
    this.repositories.set(name.toLowerCase(), added);
    return added;
  }

  pr(repository: string, number: number): SimulatedPr {
    return this.repositories.get(repository.toLowerCase())!.prs.find((pr) => pr.number === number)!;
  }

  count(from = 0, to = Infinity, kind?: SimulatedRequest['kind']): number {
    return this.requests.filter((request) => request.at >= from && request.at < to && (kind === undefined || request.kind === kind)).length;
  }

  /** Paths of the REST reads, without the query. */
  restPaths(): string[] {
    return this.requests.filter((request) => request.kind === 'rest').map((request) => request.path.split('?')[0]!);
  }

  readonly graphql = (query: string, signal?: AbortSignal): Promise<{ data: unknown; errors: unknown }> => {
    if (query.startsWith('query Checks')) {
      const commits = this.#commits(query);
      return this.#send({ kind: 'graphql', path: 'checks', repositories: commits.map(({ repository }) => repository) }, signal, () => ({ status: 200, result: this.answerGraphql(query) }));
    }
    const repositories = this.#targets(query).map((target) => target.repository);
    return this.#send({ kind: 'graphql', path: 'graphql', repositories }, signal, () => {
      if (repositories.some((name) => this.repositories.get(name.toLowerCase())?.tooLarge)) throw new Error('GitHub GraphQL: HTTP 502');
      return { status: 200, result: this.answerGraphql(query) };
    });
  };

  /** The answer to one pulse, or to a question for the checks of several commits. */
  answerGraphql(query: string): { data: Record<string, unknown>; errors: unknown[] } {
    if (query.startsWith('query Checks')) return this.#checksOf(this.#commits(query));
    const errors: unknown[] = [];
    const data: Record<string, unknown> = { rateLimit: { cost: 1, remaining: 4_999, limit: 5_000, resetAt: DEFAULT_TIME } };
    const targets = this.#targets(query);
    for (const [index, { alias, repository, body }] of targets.entries()) {
      if (targets.length > this.limitAt && index >= targets.length / 2) {
        data[alias] = null;
        errors.push({ path: [alias], message: 'Resource limits for this query exceeded.' });
        continue;
      }
      const found = this.repositories.get(repository.toLowerCase());
      const reason = found ? found.unreadable : `Could not resolve to a Repository with the name '${repository}'.`;
      data[alias] = reason === null ? this.#graphqlRepository(found!, body) : null;
      if (reason !== null) errors.push({ type: 'NOT_FOUND', path: [alias], message: reason });
      else errors.push(...this.#partErrors(found!, alias, body));
    }
    this.#searches(query, data, errors);
    return { data, errors };
  }

  /** What GitHub says beside the nulls: a number it does not know, and a branch it could not answer for. */
  #partErrors(repository: SimulatedRepository, alias: string, body: string): unknown[] {
    const unknown = [...body.matchAll(/ (p(\d+)):pullRequest\(/g)].filter(([, , number]) => !repository.prs.some((pr) => pr.number === Number(number) && pr.gone !== true));
    return [
      ...unknown.map(([, part, number]) => ({ type: 'NOT_FOUND', path: [alias, part], message: `Could not resolve to a PullRequest with the number of ${number}.` })),
      ...(repository.leftOut === 'branches' && / h0:/.test(body) ? [{ path: [alias, 'h0'], message: 'timeout' }] : []),
    ];
  }

  /** The open pull requests of the signed-in account, one line for each repository. */
  #searches(query: string, data: Record<string, unknown>, errors: unknown[]): void {
    for (const [, alias, name, first] of query.matchAll(/^(m\d+):search\(query:"repo:(\S+) is:pr is:open author:@me",type:ISSUE,first:(\d+)\)/gm)) {
      const found = this.repositories.get(name!.toLowerCase());
      const fails = !found || found.leftOut === 'mine';
      data[alias!] = fails ? null : { nodes: this.#sorted(found, true).filter((pr) => pr.mine).slice(0, Number(first)).map((pr) => this.#graphqlPr(found, pr)) };
      if (fails) errors.push({ path: [alias], message: 'timeout' });
    }
  }

  #commits(query: string): Array<{ alias: string; repository: string; sha: string }> {
    return [...query.matchAll(/^c(\d+):repository\(owner:"([^"]+)",name:"([^"]+)"\)\{object\(oid:"([^"]+)"\)/gm)]
      .map(([, index, owner, name, sha]) => ({ alias: `c${index}`, repository: `${owner}/${name}`, sha: sha! }));
  }

  /** The checks of several commits: at most 100 rows each, in GitHub's upper case. */
  #checksOf(commits: Array<{ alias: string; repository: string; sha: string }>): { data: Record<string, unknown>; errors: unknown[] } {
    const errors: unknown[] = [];
    const data = Object.fromEntries(commits.map(({ alias, repository, sha }) => {
      const found = this.repositories.get(repository.toLowerCase());
      if (!found || found.unreadable !== null) {
        errors.push({ type: 'NOT_FOUND', path: [alias], message: found?.unreadable ?? 'Could not resolve to a Repository' });
        return [alias, null];
      }
      const rows = [
        ...(found.checks[sha] ?? []).map(({ id, name, status, conclusion }) => ({
          __typename: 'CheckRun', databaseId: id, name, status: status.toUpperCase(), conclusion: conclusion?.toUpperCase() ?? null, startedAt: null, completedAt: null, checkSuite: { databaseId: CHECK_SUITE },
        })),
        ...(found.statuses?.[sha] ?? []).map(({ context, state, targetUrl }) => ({ __typename: 'StatusContext', context, state: state.toUpperCase(), targetUrl: targetUrl ?? null, createdAt: DEFAULT_TIME })),
      ];
      return [alias, { object: { oid: sha, statusCheckRollup: rows.length === 0 ? null : { contexts: { totalCount: rows.length, nodes: rows.slice(0, 100) } } } }];
    }));
    return { data, errors };
  }

  #targets(query: string): Array<{ alias: string; repository: string; body: string }> {
    return [...query.matchAll(/^r(\d+):repository\(owner:"([^"]+)",name:"([^"]+)"\)\{(.*)\}$/gm)]
      .map(([, index, owner, name, body]) => ({ alias: `r${index}`, repository: `${owner}/${name}`, body: body! }));
  }

  /** The gather's questions by number and by branch, as `gh api graphql` prints the answer. */
  readonly graphqlText = async (query: string): Promise<string> => {
    const [, owner, name] = /repository\(owner: "([^"]+)", name: "([^"]+)"\)/.exec(query)!;
    const repository = `${owner}/${name}`;
    return JSON.stringify(await this.#send({ kind: 'graphql', path: 'graphql', repositories: [repository] }, undefined, () => {
      const { issues = [], prs } = this.repositories.get(repository.toLowerCase())!;
      const errors: unknown[] = [];
      const numbered = [...query.matchAll(/(i\d+): issue\(number: (\d+)\)/g)].map(([, alias, number]) => {
        const issue = issues.find((candidate) => candidate.number === Number(number));
        if (!issue) errors.push({ type: 'NOT_FOUND', path: ['repository', alias], message: `Could not resolve to an Issue with the number of ${number}.` });
        return [alias, issue ? { state: (issue.state ?? 'open').toUpperCase() } : null];
      });
      const heads = [...query.matchAll(/(h\d+): pullRequests\(states: MERGED, headRefName: "([^"]+)"/g)].map(([, alias, head]) => [
        alias, { nodes: prs.filter((pr) => pr.state === 'merged' && pr.branch === head).map(() => ({ headRepository: { name, owner: { login: owner } } })) },
      ]);
      return { status: 200, result: { data: { repository: Object.fromEntries([...numbered, ...heads]) }, errors } };
    }));
  };

  readonly rest = <T>(request: Pick<GitHubRestRequest, 'repo' | 'path' | 'etagKey' | 'deferEtag'>): Promise<GitHubRestResult<T>> => {
    const etag = request.etagKey === undefined ? undefined : this.etags.get(request.etagKey);
    return this.#send<GitHubRestResult<T>>({ kind: 'rest', path: request.path, repositories: [request.repo], etag }, undefined, () => {
      const answer = this.answerRest(request.repo, request.path);
      if (answer === null) return { status: 404, result: { status: 404 } };
      const current = JSON.stringify(answer);
      if (etag === current) return { status: 304, result: { status: 304 } };
      if (request.etagKey !== undefined && request.deferEtag !== true) this.etags.set(request.etagKey, current);
      return { status: 200, result: { status: 200, body: answer.body as T, etag: current, nextPath: answer.nextPath } };
    });
  };

  #send<T>(request: Omit<SimulatedRequest, 'at' | 'status'>, signal: AbortSignal | undefined, answer: () => { status: number; result: T }): Promise<T> {
    return networkCall({ host: 'api.github.com', lane: 'pulse', ...(signal ? { signal } : {}) }, async () => {
      const sent: SimulatedRequest = { ...request, at: Date.now(), status: 0 };
      this.requests.push(sent);
      this.inFlight += 1;
      this.mostInFlight = Math.max(this.mostInFlight, this.inFlight);
      try {
        await Promise.resolve();
        if (this.down) throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND' }) });
        const failure = this.fail?.(sent);
        if (failure) throw failure;
        const { status, result } = answer();
        sent.status = status;
        return result;
      } finally {
        this.inFlight -= 1;
      }
    });
  }

  #rollup(repository: SimulatedRepository, sha: string): string | null {
    const checks = repository.checks[sha] ?? [];
    const statuses = repository.statuses?.[sha] ?? [];
    if (checks.length + statuses.length === 0) return null;
    if (repository.missesRequiredStatus) return 'EXPECTED';
    if (checks.some((check) => check.status !== 'completed') || statuses.some(({ state }) => state === 'pending')) return 'PENDING';
    return checks.some((check) => check.conclusion === 'failure') || statuses.some(({ state }) => state === 'failure') ? 'FAILURE' : 'SUCCESS';
  }

  #graphqlPr(repository: SimulatedRepository, pr: SimulatedPr): unknown {
    const { number, state = 'open', sha = `sha-${number}`, updatedAt = DEFAULT_TIME, mergeable = true } = pr;
    const rollup = this.#rollup(repository, sha);
    return {
      number, state: state.toUpperCase(), title: `PR ${number}`, isDraft: false, updatedAt,
      mergedAt: state === 'merged' ? updatedAt : null, closedAt: state === 'open' ? null : updatedAt,
      headRefName: pr.branch ?? `feature/pan-${number}`, headRefOid: sha, baseRefName: 'main', isCrossRepository: pr.fork === true,
      author: pr.bot ? { __typename: 'Bot', login: 'dependabot' } : { __typename: 'User', login: 'octo' },
      mergeCommit: state === 'merged' ? { oid: `merge-${number}` } : null,
      mergeable: mergeable === null ? 'UNKNOWN' : mergeable ? 'MERGEABLE' : 'CONFLICTING',
      reviewDecision: pr.reviewDecision ?? null, reviewRequests: { totalCount: pr.reviewRequested ? 1 : 0 },
      headRef: { target: { oid: sha, statusCheckRollup: rollup === null ? null : { state: rollup } } },
    };
  }

  #sorted(repository: SimulatedRepository, open: boolean): SimulatedPr[] {
    return repository.prs.filter((pr) => pr.gone !== true && ((pr.state ?? 'open') === 'open') === open)
      .sort((a, b) => Date.parse(b.updatedAt ?? DEFAULT_TIME) - Date.parse(a.updatedAt ?? DEFAULT_TIME));
  }

  #newestIssueAt({ issues, issuesAt }: SimulatedRepository): string | null {
    if (!issues?.length) return issuesAt;
    return issues.map(({ updatedAt = DEFAULT_TIME }) => updatedAt).sort().at(-1)!;
  }

  /** The question of `pipeline-membership-question.ts`: only the parts it asks for, a page at a time. */
  #membership(repository: SimulatedRepository, body: string): unknown {
    const at = (issue: SimulatedIssue) => Date.parse(issue.updatedAt ?? DEFAULT_TIME);
    const all = repository.issues ?? [];
    const open = all.filter(({ state = 'open' }) => state === 'open');
    const page = (issues: SimulatedIssue[], args: string) => {
      const from = Number(/after:"(\d+)"/.exec(args)?.[1] ?? 0);
      const to = from + Number(/first:(\d+)/.exec(args)![1]);
      return {
        totalCount: issues.length, pageInfo: { hasNextPage: to < issues.length, endCursor: String(to) },
        nodes: issues.slice(from, to).map(({ number, state = 'open', labels = [] }) => ({ number, state: state.toUpperCase(), labels: { nodes: labels.map((name) => ({ name })) } })),
      };
    };
    return Object.fromEntries([...body.matchAll(/(\w+):(?:issues|pullRequests)\((.*?)\)\{/g)].map(([, part, args]) => {
      if (part === 'newest') {
        const newest = this.#newestIssueAt(repository);
        return [part, { nodes: newest === null ? [] : [{ updatedAt: newest }] }];
      }
      if (part === 'count') return [part, { totalCount: open.length }];
      if (part === 'labelled') {
        const wanted = JSON.parse(/labels:(\[.*?\])/.exec(args!)![1]!) as string[];
        return [part, page(all.filter(({ labels = [] }) => labels.some((label) => wanted.includes(label))), args!)];
      }
      if (part === 'issues') {
        const since = /since:"([^"]+)"/.exec(args!)?.[1];
        return [part, page(since ? all.filter((issue) => at(issue) >= Date.parse(since)).sort((a, b) => at(a) - at(b)) : open, args!)];
      }
      const merged = this.#sorted(repository, false).filter((pr) => pr.state === 'merged');
      return [part, {
        pageInfo: { hasNextPage: merged.length > 100 },
        nodes: merged.slice(0, 100).map(({ number, branch = `feature/pan-${number}`, updatedAt = DEFAULT_TIME, fork }) => ({ headRefName: branch, updatedAt, isCrossRepository: fork === true })),
      }];
    }));
  }

  /** The newest pull request of all, and the count of open ones. */
  #shortParts(repository: SimulatedRepository, open: readonly SimulatedPr[]): object {
    const [newest] = [...open, ...this.#sorted(repository, false)].sort((a, b) => Date.parse(b.updatedAt ?? DEFAULT_TIME) - Date.parse(a.updatedAt ?? DEFAULT_TIME));
    return {
      newest: repository.leftOut === 'newest' ? null : { nodes: newest ? [{ number: newest.number, updatedAt: newest.updatedAt ?? DEFAULT_TIME }] : [] },
      open: repository.leftOut === 'openCount' ? null : { totalCount: open.length },
    };
  }

  #graphqlRepository(repository: SimulatedRepository, body: string): unknown {
    if (/(?:issues|labelled):issues\(/.test(body)) return this.#membership(repository, body);
    const newestIssueAt = this.#newestIssueAt(repository);
    const page = (part: string) => Number(new RegExp(`${part}:pullRequests\\([^)]*first:(\\d+)`).exec(body)?.[1]);
    const open = this.#sorted(repository, true);
    const branch = { name: 'main', target: { oid: repository.head.sha, committedDate: repository.head.committedAt, statusCheckRollup: repository.head.rollup === null ? null : { state: repository.head.rollup } } };
    return {
      issues: { nodes: newestIssueAt === null ? [] : [{ updatedAt: newestIssueAt }] },
      branch,
      ...(repository.workflows === 'unsaid' ? {} : { workflows: repository.workflows === null ? null : { oid: repository.workflows ?? 'workflows-1' } }),
      ...(body.includes(' ci:ref(') ? { ci: { ...branch, name: /refs\/heads\/([^"]+)/.exec(body)![1] } } : {}),
      ...(body.includes(' newest:pullRequests(') ? this.#shortParts(repository, open) : {
        open: { totalCount: open.length, ...(Number.isNaN(page('open')) ? {} : { nodes: open.slice(0, page('open')).map((pr) => this.#graphqlPr(repository, pr)) }) },
        ...(repository.leftOut === 'finished' ? {} : { finished: { nodes: this.#sorted(repository, false).slice(0, page('finished')).map((pr) => this.#graphqlPr(repository, pr)) } }),
      }),
      ...Object.fromEntries([...body.matchAll(/ p(\d+):pullRequest/g)].map(([, number]) => {
        const pr = repository.prs.find((candidate) => candidate.number === Number(number) && candidate.gone !== true);
        return [`p${number}`, pr ? this.#graphqlPr(repository, pr) : null];
      })),
      ...Object.fromEntries([...body.matchAll(/ (h\d+):pullRequests\(states:OPEN,headRefName:("(?:[^"\\]|\\.)*"),first:(\d+)/g)].map(([, alias, branch, first]) => [alias, repository.leftOut === 'branches' ? null : {
        nodes: open.filter((pr) => (pr.branch ?? `feature/pan-${pr.number}`) === JSON.parse(branch!)).slice(0, Number(first)).map((pr) => this.#graphqlPr(repository, pr)),
      }])),
    };
  }

  #restPr({ number, state = 'open', sha = `sha-${number}`, updatedAt = DEFAULT_TIME, branch = `feature/pan-${number}`, reviewRequested, fork, bot }: SimulatedPr): unknown {
    return {
      number, title: `PR ${number}`, state: state === 'open' ? 'open' : 'closed', merged: state === 'merged', draft: false, updated_at: updatedAt,
      merged_at: state === 'merged' ? updatedAt : null, closed_at: state === 'open' ? null : updatedAt, merge_commit_sha: `merge-${number}`,
      head: { ref: branch, sha, repo: { id: fork ? 2 : 1 } }, base: { ref: 'main', repo: { id: 1 } }, user: { login: bot ? 'dependabot[bot]' : 'octo' },
      requested_reviewers: reviewRequested ? [{}] : [], requested_teams: [],
    };
  }

  /** The answer to a read of pull requests, checks or runs; null is a 404. */
  answerRest(name: string, path: string): { body: unknown; nextPath: string | null } | null {
    const repository = this.repositories.get(name.toLowerCase());
    const url = new URL(path, 'https://api.github.com/');
    if (!repository || repository.unreadable !== null) return null;
    const commit = /\/commits\/([^/]+)\/(check-runs|status)$/.exec(url.pathname);
    if (commit) return { body: commit[2] === 'status' ? { statuses: (repository.statuses?.[commit[1]!] ?? []).map(({ targetUrl, ...status }) => ({ ...status, target_url: targetUrl ?? null })) } : { check_runs: (repository.checks[commit[1]!] ?? []).map((run) => ({ ...run, check_suite: { id: CHECK_SUITE } })) }, nextPath: null };
    if (url.pathname.includes('/actions/')) {
      const [sha, ofCi] = [url.searchParams.get('head_sha'), url.pathname.includes('/workflows/ci.yml/')];
      return { body: { workflow_runs: (repository.runs ?? []).filter((run) => (sha === null || run.head_sha === sha) && (!ofCi || run.path === '.github/workflows/ci.yml')) }, nextPath: null };
    }
    const one = /\/pulls\/(\d+)$/.exec(url.pathname);
    if (one) {
      const pr = repository.prs.find((candidate) => candidate.number === Number(one[1]) && candidate.gone !== true);
      return pr ? { body: this.#restPr(pr), nextPath: null } : null;
    }
    const page = Number(url.searchParams.get('page') ?? 1);
    const open = this.#sorted(repository, true);
    return {
      body: open.slice((page - 1) * this.perPage, page * this.perPage).map((pr) => this.#restPr(pr)),
      nextPath: open.length > page * this.perPage ? `repos/${name}/pulls?state=open&page=${page + 1}` : null,
    };
  }
}
