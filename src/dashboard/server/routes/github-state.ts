/**
 * PAN-6698 WI-7: PR and CI state, and waits on it, so agents, the CLI and the
 * Flywheel never poll GitHub themselves.
 *
 * - `GET /api/github/pull-requests/:owner/:repo/:number[/wait]`
 * - `GET /api/github/pull-requests/by-issue/:issueId`
 * - `GET /api/github/ci/:owner/:repo[/wait]`
 * - `GET /api/github/local-state` (PAN-7396): everything the dashboard knows about GitHub, for the deacon.
 * - `GET /api/github/discussions/:owner/:repo/:number` (PAN-7309): the text of an issue or pull request, only from
 *   accounts Overdeck trusts. A reviewer reads it instead of `gh`, whose shim refuses comments and issue text.
 *
 * Scope `read:state`. A wait blocks for at most one chunk (`timeoutMs`, 1 to
 * 50,000) and answers `done` with an outcome, or `pending` to be called again.
 * It holds no GitHub call open. The state is a derived cache: a merge, a
 * verdict or a DoD check still reads GitHub itself.
 *
 * A peer dashboard receives no webhooks, so it answers 503 and the CLI makes
 * its own read. An isolated agent gets answers only for a registered project's
 * repository, because the reads run with the operator's GitHub rights.
 */
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { resolveProjectForRepo } from '../../../lib/ci/project-ci-observation.js';
import { readGithubDiscussion } from '../../../lib/cloister/github-discussion.js';
import { currentDeferred } from '../../../lib/github-state/deferred.js';
import type { GitHubLocalStateSnapshot } from '../../../lib/github-state/local-view.js';
import { isRepositoryName } from '../../../lib/github-state/pulse.js';
import { WAIT_CHUNK_MS } from '../../../lib/mcp/tool.js';
import { asAsked } from '../../../lib/network/network-call.js';
import { currentResting } from '../../../lib/projects/resting.js';
import { jsonResponse } from '../http-helpers.js';
import { isolatedCallerOf } from '../isolated-agent-fence.js';
import { gitHubLocalStateSnapshot, type SnapshotRequest } from '../services/github-state-service.js';
import { ciWaitOutcome, isPrWaitCondition, PR_WAIT_CONDITIONS, prWaitOutcome } from '../services/github-wait/predicates.js';
import {
  ciInterestKey, ciJudgementOf, GitHubStateUnavailable, githubStateSource, isRegisteredRepository, prInterestKey, repoChangeKey,
  type CiStateView, type GitHubStateSource, type PrStateView,
} from '../services/github-wait/sources.js';
import { waitFor } from '../services/github-wait/wait-core.js';
import { type DashboardCredential, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { parseWaitTimeoutMs, type SelfRouteResult } from './self-jobs.js';
import { isRallyId } from '../../../lib/issue-id-pattern.js';

export interface GitHubStateRouteDeps {
  source?: GitHubStateSource;
  isPeer?: () => boolean;
  isIsolated?: (credential: DashboardCredential | null) => boolean;
  isRegistered?: (repository: string) => Promise<boolean>;
  defaultBranch?: (repository: string) => string;
  /** PAN-7222: why no review of the PR can come, or null; `noReviewComing` by default. */
  noReviewComing?: (repository: string, number: number) => Promise<string | null>;
  readDiscussion?: typeof readGithubDiscussion;
  localState?: (request: SnapshotRequest) => Promise<GitHubLocalStateSnapshot | 'off' | null>;
}

export interface GitHubStateRequest {
  params: Record<string, string | undefined>;
  query: URLSearchParams;
  credential?: DashboardCredential | null;
  signal?: AbortSignal;
}

const PEER: SelfRouteResult = { status: 503, body: { error: 'reader-unavailable' } };
const UNKNOWN_PR: SelfRouteResult = { status: 404, body: { error: 'unknown-pr' } };
const UNKNOWN_CI: SelfRouteResult = { status: 404, body: { error: 'unknown-ci' } };
const bad = (message: string): SelfRouteResult => ({ status: 400, body: { error: message } });

const NAME = /^[A-Za-z0-9._-]+$/;
const HOST = /^[A-Za-z0-9.-]+$/;
const SHA = /^[0-9a-f]{40}$/i;

const isPeer = (deps: GitHubStateRouteDeps): boolean => (deps.isPeer ?? isPeerDashboardProcess)();

function repositoryOf(params: GitHubStateRequest['params']): string | null {
  const { owner = '', repo = '' } = params;
  return NAME.test(owner) && NAME.test(repo) ? `${owner}/${repo}` : null;
}

/** False when an isolated agent asks about a repository no registered project tracks. */
async function mayRead(request: GitHubStateRequest, host: string, repository: string, deps: GitHubStateRouteDeps): Promise<boolean> {
  const isolated = deps.isIsolated ?? ((credential) => isolatedCallerOf(credential) !== null);
  if (!isolated(request.credential ?? null)) return true;
  return host === 'github.com' && await (deps.isRegistered ?? isRegisteredRepository)(repository);
}

/** A read that failed on GitHub's side is 503, never "no such PR". */
async function guarded(read: () => Promise<SelfRouteResult>): Promise<SelfRouteResult> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof GitHubStateUnavailable) return { status: 503, body: { error: 'github-unavailable', message: error.message } };
    throw error;
  }
}

async function prKeyOf(request: GitHubStateRequest, deps: GitHubStateRouteDeps) {
  const repository = repositoryOf(request.params);
  const number = Number(request.params['number']);
  const host = (request.query.get('host') ?? 'github.com').toLowerCase();
  if (!repository || !Number.isSafeInteger(number) || number < 1 || !HOST.test(host)) return bad('expected /<owner>/<repo>/<number>, and host must be a hostname');
  return await mayRead(request, host, repository, deps) ? { key: { host, repository, number } } : UNKNOWN_PR;
}

export async function handlePrState(request: GitHubStateRequest, deps: GitHubStateRouteDeps = {}): Promise<SelfRouteResult> {
  if (isPeer(deps)) return PEER;
  const target = await prKeyOf(request, deps);
  if (!('key' in target)) return target;
  return guarded(async () => {
    const pr = await (deps.source ?? githubStateSource()).readPr(target.key);
    return pr ? { status: 200, body: pr } : UNKNOWN_PR;
  });
}

/** A peer dashboard answers too: the read needs no webhooks. */
export async function handleDiscussion(request: GitHubStateRequest, deps: GitHubStateRouteDeps = {}): Promise<SelfRouteResult> {
  const target = await prKeyOf(request, deps);
  if (!('key' in target)) return target;
  // For every caller: whoever opens a pull request here is trusted only because the repository is the operator's.
  if (target.key.host !== 'github.com' || !await (deps.isRegistered ?? isRegisteredRepository)(target.key.repository)) {
    return { status: 403, body: { error: 'unregistered-repository', message: `${target.key.repository} belongs to no registered project` } };
  }
  try {
    const text = await (deps.readDiscussion ?? readGithubDiscussion)(target.key.repository, target.key.number);
    return text === null ? { status: 404, body: { error: 'unknown-discussion' } } : { status: 200, body: { text } };
  } catch (error) {
    return { status: 503, body: { error: 'github-unavailable', message: error instanceof Error ? error.message : String(error) } };
  }
}

export async function handlePrByIssue(request: GitHubStateRequest, deps: GitHubStateRouteDeps = {}): Promise<SelfRouteResult> {
  if (isPeer(deps)) return PEER;
  const issueId = request.params['issueId'] ?? '';
  if (!isRallyId(issueId) && !/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(issueId)) return bad('issueId must look like PAN-123');
  return guarded(async () => {
    const source = deps.source ?? githubStateSource();
    const key = await source.findIssuePr(issueId);
    const pr = key ? await source.readPr(key) : null;
    return pr ? { status: 200, body: pr } : { status: 404, body: { error: 'no-pr' } };
  });
}

export async function handlePrWait(request: GitHubStateRequest, deps: GitHubStateRouteDeps = {}): Promise<SelfRouteResult> {
  if (isPeer(deps)) return PEER;
  const until = request.query.get('until');
  if (!isPrWaitCondition(until)) return bad(`until must be one of ${PR_WAIT_CONDITIONS.join(', ')}`);
  const timeout = parseWaitTimeoutMs(request.query.get('timeoutMs'));
  if (!timeout.ok) return bad(`timeoutMs must be an integer from 1 to ${WAIT_CHUNK_MS}`);
  const target = await prKeyOf(request, deps);
  if (!('key' in target)) return target;

  const source = deps.source ?? githubStateSource();
  const stop = new AbortController();
  const forward = () => stop.abort();
  request.signal?.addEventListener('abort', forward, { once: true });
  if (request.signal?.aborted) stop.abort();
  let unknown = false;
  const { host, repository, number } = target.key;
  // Asked beside the wait, so a slow read never holds the first answer back.
  let noReview: string | null = null;
  let wakeForNoReview: (() => void) | null = null;
  if (until === 'review' && host === 'github.com') {
    const ask = deps.noReviewComing ?? (async (repo, pr) => (await import('../../../lib/cloister/follow-up-pr.js')).noReviewComing(repo, pr));
    void ask(repository, number).then((reason) => { noReview = reason; if (reason) wakeForNoReview?.(); }, () => undefined);
  }
  const result = await waitFor<PrStateView>({
    read: async () => {
      const pr = await source.readPr(target.key);
      if (!pr) {
        unknown = true;
        stop.abort();
      }
      return pr;
    },
    done: (pr) => prWaitOutcome(until, pr.snapshot)
      ?? (noReview ? { outcome: 'failure', reason: 'no-review-coming', detail: noReview } : null),
    changeKey: repoChangeKey(repository),
    onChange: (key, listener) => { wakeForNoReview = listener; return source.onChange(key, listener); },
    holdInterest: () => source.holdInterest(prInterestKey(target.key)),
    timeoutMs: timeout.value,
    signal: stop.signal,
  });
  request.signal?.removeEventListener('abort', forward);
  if (result.status === 'done') return { status: 200, body: { status: 'done', ...result.outcome, pr: result.value } };
  return unknown && result.value === null ? UNKNOWN_PR : { status: 200, body: { status: 'pending', pr: result.value } };
}

async function ciTargetOf(request: GitHubStateRequest, deps: GitHubStateRouteDeps) {
  const repository = repositoryOf(request.params);
  if (!repository) return bad('expected /<owner>/<repo>');
  const sha = request.query.get('sha')?.toLowerCase();
  if (sha !== undefined && !SHA.test(sha)) return bad('sha must be a full 40-character commit SHA');
  if (!await mayRead(request, 'github.com', repository, deps)) return UNKNOWN_CI;
  const branch = request.query.get('branch')
    || (deps.defaultBranch ?? ((name) => resolveProjectForRepo(name)?.branch ?? 'main'))(repository);
  return { repository, branch, sha };
}

export async function handleCiState(request: GitHubStateRequest, deps: GitHubStateRouteDeps = {}): Promise<SelfRouteResult> {
  if (isPeer(deps)) return PEER;
  const target = await ciTargetOf(request, deps);
  if (!('repository' in target)) return target;
  const ci = await (deps.source ?? githubStateSource()).readCi(target.repository, target.branch, target.sha);
  return ci ? { status: 200, body: ci } : UNKNOWN_CI;
}

export async function handleCiWait(request: GitHubStateRequest, deps: GitHubStateRouteDeps = {}): Promise<SelfRouteResult> {
  if (isPeer(deps)) return PEER;
  const timeout = parseWaitTimeoutMs(request.query.get('timeoutMs'));
  if (!timeout.ok) return bad(`timeoutMs must be an integer from 1 to ${WAIT_CHUNK_MS}`);
  const target = await ciTargetOf(request, deps);
  if (!('repository' in target)) return target;

  const source = deps.source ?? githubStateSource();
  const { repository, branch } = target;
  // With no commit named, the wait settles on the first CI head it sees.
  let { sha } = target;
  const result = await waitFor<CiStateView>({
    read: async () => {
      const ci = await source.readCi(repository, branch, sha);
      sha ??= ci?.sha ?? undefined;
      return ci;
    },
    done: (ci) => {
      const judgement = ciJudgementOf(ci);
      return judgement ? ciWaitOutcome(judgement, Date.now()) : null;
    },
    changeKey: repoChangeKey(repository),
    onChange: (key, listener) => source.onChange(key, listener),
    holdInterest: () => source.holdInterest(ciInterestKey(repository, branch, sha)),
    timeoutMs: timeout.value,
    ...(request.signal ? { signal: request.signal } : {}),
  });
  return { status: 200, body: result.status === 'done' ? { status: 'done', ...result.outcome, ci: result.value } : { status: 'pending', ci: result.value } };
}

/**
 * `?since=<version>` answers `unchanged`; `?refresh=1|<owner/repo>` asks GitHub first, unless it
 * confirmed that within the last minute; `&changed=1` always asks (PAN-7615); `?hold=<owner/repo>,…` holds until
 * the next request. `?first=1` waits for the first pulse after a start, for at most 10 seconds; until it was answered,
 * every answer says `waiting` (PAN-7441). Every answer names what rests (PAN-7684) and whose turn has not come (PAN-7683).
 */
export async function handleLocalState(request: GitHubStateRequest, deps: GitHubStateRouteDeps = {}): Promise<SelfRouteResult> {
  if (isPeer(deps)) return PEER;
  // It names every repository of the operator.
  const isolated = deps.isIsolated ?? ((credential) => isolatedCallerOf(credential) !== null);
  if (isolated(request.credential ?? null)) return { status: 403, body: { error: 'not-for-agents' } };
  const refresh = request.query.get('refresh');
  const hold = (request.query.get('hold') ?? '').split(',').filter(Boolean);
  const names = [...hold, ...(refresh !== null && refresh !== '1' ? [refresh] : [])];
  if (names.some((name) => !isRepositoryName(name))) return bad('hold and refresh must name repositories as owner/repo');
  const state = await (deps.localState ?? gitHubLocalStateSnapshot)({ hold, ...(request.query.get('first') === '1' ? { first: true } : {}), ...(refresh === null ? {} : { refresh: refresh === '1' ? true : refresh, changed: request.query.get('changed') === '1' }) });
  if (state === null) return PEER;
  // The Deacon leaves out the same projects (PAN-7684), and waits for the same repositories (PAN-7683).
  const left = { resting: currentResting(), deferred: currentDeferred() };
  if (state === 'off') return { status: 200, body: { mode: 'off', ...left } };
  if (state.version !== request.query.get('since')) return { status: 200, body: { mode: 'serve', ...left, ...state } };
  return { status: 200, body: { mode: 'serve', unchanged: true, ...left, ...(state.waiting ? { waiting: true } : {}) } };
}

/** PAN-7552: agents and `pan` commands ask here, so what is read for them is asked for. Only the Deacon asks for the local state. */
function respond(handle: (request: GitHubStateRequest) => Promise<SelfRouteResult>, isAsked = true) {
  return httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const url = HttpServerRequest.toURL(request);
    const query = Option.isSome(url) ? url.value.searchParams : new URLSearchParams();
    const credential = resolveRequestCredential(request);
    const run = (signal: AbortSignal) => handle({ params, query, credential, signal });
    const result = yield* Effect.promise((signal) => (isAsked ? asAsked(() => run(signal)) : run(signal)));
    return jsonResponse(result.body, { status: result.status });
  }));
}

export function makeGitHubStateRouteLayer(deps: GitHubStateRouteDeps = {}) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/github/local-state', respond((request) => handleLocalState(request, deps), false)),
    HttpRouter.add('GET', '/api/github/pull-requests/by-issue/:issueId', respond((request) => handlePrByIssue(request, deps))),
    HttpRouter.add('GET', '/api/github/pull-requests/:owner/:repo/:number', respond((request) => handlePrState(request, deps))),
    HttpRouter.add('GET', '/api/github/pull-requests/:owner/:repo/:number/wait', respond((request) => handlePrWait(request, deps))),
    HttpRouter.add('GET', '/api/github/discussions/:owner/:repo/:number', respond((request) => handleDiscussion(request, deps))),
    HttpRouter.add('GET', '/api/github/ci/:owner/:repo', respond((request) => handleCiState(request, deps))),
    HttpRouter.add('GET', '/api/github/ci/:owner/:repo/wait', respond((request) => handleCiWait(request, deps))),
  );
}

export const githubStateRouteLayer = makeGitHubStateRouteLayer();
