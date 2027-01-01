/**
 * Webhook route module — Effect HttpRouter.Layer (PAN-905)
 *
 * POST /api/webhooks/github
 *   Receives GitHub webhook events via smee.io relay.
 *   Verifies X-Hub-Signature-256 HMAC-SHA256 signature.
 *   Dispatches to per-event-type handlers.
 *
 *   Limits: a body over 25 MiB, which GitHub never sends, answers 413.
 *   PAN-8192: a signed event also goes to the rules of the managed bots. Their
 *   runs are stored before the answer; when that fails it is a 503, and a
 *   redelivery runs.
 *
 *   Handlers run detached after the 200 response; a failed dispatch logs
 *   `[webhook] Dispatch failed`.
 *
 *   Accepted deliveries are logged as one count a minute
 *   (services/webhook-event-counter.ts, PAN-6889). Refused, stale and duplicate
 *   deliveries are not counted; their lines, and the line for a failed
 *   dispatch, are still logged at once.
 */

import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readCappedBody } from '../capped-body.js';
import { jsonResponse } from '../http-helpers.js';
import { currentManagedBotEvents } from '../services/managed-bots/automation-event-port.js';
import { httpHandler } from './http-handler.js';
import { sharedSignedReplayGuard, signedDeliveryKey, type SignedReplayGuard } from '../../../lib/signed-delivery-replay.js';
import { APP_DIR } from '../../../lib/github-app-auth.js';
import { noteGitHubWebhook } from '../../../lib/github-state/active.js';
import type { EventIssue } from '../../../lib/github-state/issue-events.js';
import { isIssueGone } from '../../../lib/github-state/reducers.js';
import { isFreshGitHubWebhook } from '../../../lib/webhook-freshness.js';
import {
  handleCheckSuite,
  handleCheckRun,
  handleIssueComment,
  handlePullRequest,
  handlePullRequestReview,
  handlePullRequestReviewComment,
  handlePullRequestReviewThread,
  handleStatus,
  isPolyrepoMemberRepository,
  type WebhookPayload,
} from '../../../lib/webhook-handlers.js';
import { getSharedIssueService } from '../services/issue-service-singleton.js';
import { webhookRepositoryRole } from '../services/tracker-config.js';
import { countWebhookEvent } from '../services/webhook-event-counter.js';
import { currentManagedBotTracker } from '../services/managed-bots/routes-port.js';

/** What GitHub sends at most. */
const GITHUB_BODY_MAX_BYTES = 25 * 1_048_576;
const WEBHOOK_SECRET_PATH = join(APP_DIR, 'webhook-secret');

// ─── Lazy async secret loading (defers to first request so tests can mock fs) ─

let _cachedWebhookSecret: string | null | undefined = undefined;
let _secretLoadPromise: Promise<void> | null = null;

async function loadWebhookSecret(): Promise<void> {
  try {
    if (!existsSync(WEBHOOK_SECRET_PATH)) {
      _cachedWebhookSecret = null;
      return;
    }
    const { readFile } = await import('node:fs/promises');
    const content = await readFile(WEBHOOK_SECRET_PATH, 'utf-8');
    _cachedWebhookSecret = content.trim() || null;
  } catch {
    _cachedWebhookSecret = null;
  }
}

/** Forgets the secret, so the next delivery reads the file again (a new App has a new one, PAN-6896). */
export function forgetWebhookSecret(): void {
  _cachedWebhookSecret = undefined;
  _secretLoadPromise = null;
}

async function ensureSecretLoaded(): Promise<void> {
  _secretLoadPromise ??= loadWebhookSecret();
  await _secretLoadPromise;
  // PAN-6896: only a secret that was found is kept. An App set up later works without a restart.
  if (_cachedWebhookSecret === null) forgetWebhookSecret();
}

function getWebhookSecret(): string | null | undefined {
  return _cachedWebhookSecret;
}

/** Reset secret cache — called by tests between cases. */
export function _resetWebhookSecretForTests(): void {
  forgetWebhookSecret();
  _replayGuardForTests = null;
}

let _replayGuardForTests: SignedReplayGuard | null = null;

/** Tests give each case its own replay guard; production uses the process-wide one. */
export function _setWebhookReplayGuardForTests(guard: SignedReplayGuard | null): void {
  _replayGuardForTests = guard;
}

function replayGuard(): SignedReplayGuard {
  return _replayGuardForTests ?? sharedSignedReplayGuard('githubWebhook');
}

export function verifySignature(body: string, signature: string, secret: string): boolean {
  const expected = `sha256=${createHmac('sha256', secret).update(body, 'utf-8').digest('hex')}`;
  try {
    const expectedBuf = Buffer.from(expected);
    const actualBuf = Buffer.from(signature);
    if (expectedBuf.length !== actualBuf.length) return false;
    return timingSafeEqual(expectedBuf, actualBuf);
  } catch {
    return false;
  }
}

interface SignedBody {
  body: string;
  verified: boolean;
}

async function delegateFromGitHub(event: 'issue_comment' | 'issues', payload: WebhookPayload, signed: SignedBody): Promise<void> {
  const { delegateGitHub } = await import('../services/factory-github.js');
  const receipt = await delegateGitHub({ event, payload, ...signed });
  // Release the replay key so GitHub's Redeliver can retry an unavailable request.
  if (receipt.kind === 'unavailable') throw new Error(`github delegation unavailable: ${receipt.reason}`);
}

/** PAN-8194: the events that can name a managed bot. */
const BOT_EVENTS: ReadonlySet<string> = new Set(['issue_comment', 'issues', 'pull_request', 'pull_request_review', 'pull_request_review_comment']);

/** PAN-8194: a request that names a managed bot goes to that bot, and to nothing else. It is stored when this resolves, and rejects when it could not be. */
async function isForNamedBot(event: string, payload: WebhookPayload, { verified }: SignedBody): Promise<boolean> {
  if (!BOT_EVENTS.has(event)) return false;
  return await currentManagedBotTracker()?.github({ event, payload, verified }) ?? false;
}

/** PAN-8194: what is shown of a request on a pull request follows the checks of its commit. */
function noteCheckForBots(event: string, payload: WebhookPayload): void {
  currentManagedBotTracker()?.checked(event, payload);
}

/**
 * PAN-6816: the events an untracked polyrepo member repo may send. Their
 * handlers only refresh that member's cached PR listing, or (PAN-6698) its
 * records in the GitHub state store. Any other event,
 * such as an issue comment that could delegate work, stays refused.
 */
const MEMBER_REPO_EVENTS: ReadonlySet<string> = new Set([
  'check_suite', 'check_run', 'pull_request', 'pull_request_review', 'status', 'workflow_run', 'push',
]);

/** PAN-7657: GitHub sends these to every App, about the App and not about a repository. They only make Overdeck ask again who has it. */
const INSTALLATION_EVENTS: ReadonlySet<string> = new Set(['installation', 'installation_repositories']);

/** PAN-7574: the ticket goes into the issue list at once. PAN-4507: one that cannot be taken over makes the repository due. */
function takeOverTicket(eventType: string, payload: WebhookPayload): void {
  const { issue, repository } = payload;
  if (issue ? issue.pull_request !== undefined : eventType !== 'issues') return;
  const service = getSharedIssueService();
  const isTaken = issue !== undefined && (isIssueGone(eventType, payload.action)
    ? issue.number !== undefined && service.dropGitHubIssue(repository?.full_name, issue.number)
    : service.takeIssueEvent(repository?.full_name, issue as unknown as EventIssue));
  if (!isTaken) service.resetPollCadence('github', repository?.full_name);
}

async function dispatchWebhook(eventType: string, payload: WebhookPayload, signed: SignedBody, forBot: () => Promise<boolean>): Promise<void> {
  if (INSTALLATION_EVENTS.has(eventType)) {
    const { forgetAppInstallations } = await import('../../../lib/github-app-installations.js');
    forgetAppInstallations();
    return;
  }
  // PAN-6698: the store takes the payload first, so a reader the handlers wake finds it applied.
  noteGitHubWebhook(eventType, payload);
  switch (eventType) {
    case 'workflow_run':
    case 'push':
      // Only the GitHub state store reads these.
      break;
    case 'check_suite':
      await handleCheckSuite(payload);
      noteCheckForBots(eventType, payload);
      break;
    case 'check_run':
      await handleCheckRun(payload);
      noteCheckForBots(eventType, payload);
      break;
    case 'pull_request':
      await handlePullRequest(payload);
      noteCheckForBots(eventType, payload);
      await forBot();
      break;
    case 'pull_request_review':
      await handlePullRequestReview(payload);
      await forBot();
      break;
    case 'pull_request_review_comment':
      await handlePullRequestReviewComment(payload);
      await forBot();
      break;
    case 'pull_request_review_thread':
      await handlePullRequestReviewThread(payload);
      break;
    case 'issue_comment':
      await handleIssueComment(payload);
      takeOverTicket(eventType, payload);
      if (!await forBot()) await delegateFromGitHub('issue_comment', payload, signed);
      break;
    case 'status':
      await handleStatus(payload);
      noteCheckForBots(eventType, payload);
      break;
    case 'issues':
      takeOverTicket(eventType, payload);
      if (!await forBot()) await delegateFromGitHub('issues', payload, signed);
      break;
    case 'deployment_status': {
      // PAN-6518: a wake-up only; verifyRelease re-reads the deployment from the forge.
      const { handleDeploymentStatus } = await import('../services/factory-release.js');
      await handleDeploymentStatus(payload);
      break;
    }
    default:
      // Unknown events are silently accepted (GitHub expects 200)
      break;
  }
}

/**
 * Core webhook handler logic — extracted for testability.
 * Takes the raw body and headers directly so tests don't need to mock
 * Effect's HttpServerRequest service.
 */
export function runWebhookHandler(
  body: string,
  headers: Record<string, string | string[] | undefined>,
): Effect.Effect<ReturnType<typeof jsonResponse>, never, never> {
  return httpHandler(Effect.gen(function* () {
    const eventType = headers['x-github-event'];
    const signature = headers['x-hub-signature-256'];

    if (!eventType || typeof eventType !== 'string') {
      return jsonResponse({ error: 'Missing X-GitHub-Event header' }, { status: 400 });
    }

    // Load secret on first request (lazy so tests can mock fs before import)
    let secret = getWebhookSecret();
    if (secret === undefined) {
      yield* Effect.promise(() => ensureSecretLoaded());
      secret = getWebhookSecret();
    }

    if (secret) {
      // Production mode: verify HMAC signature
      if (!signature || typeof signature !== 'string') {
        return jsonResponse({ error: 'Missing X-Hub-Signature-256 header' }, { status: 400 });
      }
      if (!verifySignature(body, signature, secret)) {
        console.warn('[webhook] Invalid HMAC signature — rejecting');
        return jsonResponse({ error: 'Invalid signature' }, { status: 401 });
      }
    } else if (process.env.OVERDECK_DEV_WEBHOOKS === '1') {
      console.warn('[webhook] OVERDECK_DEV_WEBHOOKS=1 — skipping HMAC verification (dev mode)');
    } else {
      return jsonResponse(
        { error: 'Webhook secret not configured. Run pan github connect to set it up.' },
        { status: 503 },
      );
    }

    let payload: WebhookPayload;
    try {
      payload = JSON.parse(body) as WebhookPayload;
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, { status: 400 });
    }

    // Repository authorization: reject events from unconfigured repos
    const isAboutTheApp = Boolean(secret) && INSTALLATION_EVENTS.has(eventType);
    const repoFullName = isAboutTheApp ? 'the GitHub App' : payload.repository?.full_name;
    // PAN-8020: a comment on a pull request is about the code, although GitHub sends it as an issue_comment.
    const isAboutTicket = eventType === 'issues' || (eventType === 'issue_comment' && !payload.issue?.pull_request);
    const role = webhookRepositoryRole(repoFullName);
    const allowed = isAboutTheApp || (isAboutTicket ? role.tickets : role.code)
      || (MEMBER_REPO_EVENTS.has(eventType) && (yield* Effect.promise(() => isPolyrepoMemberRepository(repoFullName))));
    // Not a 403: GitHub would show a failed delivery for each one.
    if (!allowed && (role.code || role.tickets)) {
      return jsonResponse({ ignored: isAboutTicket ? 'the tickets are in another repository' : 'only the tickets are in this repository' });
    }
    if (!repoFullName || !allowed) {
      console.warn(`[webhook] Repository not allowed: ${repoFullName ?? 'unknown'}`);
      return jsonResponse({ error: 'Repository not allowed' }, { status: 403 });
    }

    // PAN-5701: signed deliveries only. A GitHub signature carries no timestamp, and
    // X-GitHub-Delivery and X-GitHub-Event are unsigned, so (1) a body whose own signed times are
    // older than 24 hours is not dispatched (webhook-freshness.ts), and (2) a signed body already
    // handled within the replay window is answered 200 and not dispatched again
    // (signed-delivery-replay.ts). The key is confirmed only once the dispatch finished, so a
    // reload mid-dispatch or a failed dispatch leaves a redelivery free to run.
    const replayKey = secret ? signedDeliveryKey('github-webhook', body) : null;
    const guard = replayGuard();
    if (replayKey) {
      if (!isFreshGitHubWebhook(payload, Date.now())) {
        console.warn(`[webhook] Stale ${eventType} delivery from ${repoFullName} ignored`);
        return jsonResponse({ received: true, stale: true, event: eventType });
      }
      const claim = yield* Effect.promise(() => guard.claim(replayKey, Date.now()));
      if (claim === 'duplicate') {
        console.log(`[webhook] Duplicate ${eventType} delivery from ${repoFullName} ignored`);
        return jsonResponse({ received: true, duplicate: true, event: eventType });
      }
      if (claim === 'in-flight') {
        return jsonResponse({ error: 'the same delivery is still being handled' }, { status: 503, headers: { 'Retry-After': '60' } });
      }
    }

    // Dispatch handlers detached from this request: they run after the 200
    // response is sent, and a failed dispatch logs `[webhook] Dispatch failed`.
    // The dispatch is called first: it updates the GitHub state store at once, so a rule sees the commit of this event.
    const signed = { body, verified: Boolean(secret) };
    let asked: Promise<boolean> | null = null;
    const forBot = (): Promise<boolean> => (asked ??= isForNamedBot(eventType, payload, signed));
    const dispatched = dispatchWebhook(eventType, payload, signed, forBot);
    const rulesDone = (secret ? currentManagedBotEvents()?.receiveGitHub(eventType, payload) : undefined) ?? Promise.resolve();
    void Promise.all([dispatched, rulesDone]).then(
      () => {
        if (replayKey) void guard.confirm(replayKey, Date.now()).catch(() => undefined);
      },
      (err: unknown) => {
        if (replayKey) guard.release(replayKey);
        console.error(`[webhook] Dispatch failed for ${eventType}:`, err);
      },
    );

    // What a rule or a named bot has to do is stored before GitHub hears that the event arrived.
    const isStored = yield* Effect.promise(() => Promise.all([rulesDone, forBot()]).then(() => true, () => false));
    if (!isStored) return jsonResponse({ error: 'the event could not be stored' }, { status: 503, headers: { 'Retry-After': '60' } });
    countWebhookEvent(eventType, repoFullName);
    return jsonResponse({ received: true, event: eventType });
  }));
}

const postGitHubWebhookRoute = HttpRouter.add(
  'POST',
  '/api/webhooks/github',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readCappedBody(request, GITHUB_BODY_MAX_BYTES);
    if (body === 'too-large') return jsonResponse({ error: 'event too large' }, { status: 413 });
    if (body === 'unreadable') return jsonResponse({ error: 'could not read event body' }, { status: 400 });
    return yield* runWebhookHandler(body.toString('utf8'), request.headers);
  })),
);

export const webhooksRouteLayer = postGitHubWebhookRoute;
