/**
 * Continue Codex conversations after a new sign-in (PAN-7429).
 *
 * A message whose turn failed on an expired sign-in is already in the Codex
 * thread, but Codex starts no turn by itself. `codex login` can run in any
 * terminal, so this module watches the write time of `~/.codex/auth.json`. After
 * each new write it asks the host of every waiting conversation to start one empty
 * turn, which answers those messages; no message text is sent again.
 *
 * `resumeAfterSignIn` is the one door for that timer and for the Continue button.
 * Nothing is stored: a continuation that fails again is newer than the write that
 * caused it, so it waits for the next sign-in. The timer leaves alone a turn that
 * may have done work and a failure older than 24 hours; the button does not.
 */
import { readFile, stat } from 'node:fs/promises';

import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import { resolveCodexRolloutPath } from '../agents/transcript-resolver.js';
import { isPeerDashboardProcess } from '../boot-gates.js';
import { classifyNativeCodexAuth, getNativeCodexAuthPath } from '../codex-auth.js';
import { postCodexHostOp, type HostOpOutcome } from '../codex/app-server-client.js';
import { readCodexSignInRun, type CodexSignInRun } from '../conversations/codex-sign-in-run.js';
import { isRewinding } from '../conversations/rewind-lock.js';
import { getOverdeckHome } from '../paths.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { shutdownDrainingRefusal } from '../shutdown/refusal.js';
import { isDeaconGloballyPaused } from './control-settings.js';
import { conversationWriteRefusal } from './conversation-release.js';
import { listConversations, type LegacyConversation as Conversation } from './conversations.js';

export const SIGN_IN_WATCH_MS = 5_000;
/** Without a limit, a dashboard start would wake conversations that failed weeks ago. */
const AUTOMATIC_MAX_AGE_MS = 24 * 60 * 60_000;
/** The host may first open the saved thread; each of its two requests can take 20 s. */
const HOST_OP_TIMEOUT_MS = 45_000;

export interface SignInResumeDeps {
  /** Called once for each new valid sign-in. */
  onSignIn?: () => void;
  authPath?: string;
  isFrozen?: () => boolean;
  postHostOp?: (session: string, body: Record<string, unknown>) => Promise<HostOpOutcome>;
  log?: (message: string) => void;
}

type JsonResponse = ReturnType<typeof jsonResponse>;

function refuse(status: number, code: string, error: string): JsonResponse {
  return jsonResponse({ error, code }, { status });
}

function hasCodexRollout(conv: Conversation): boolean {
  const behavior = getHarnessBehavior(conv.harness);
  return behavior.usesCodexHome && behavior.transcriptKind === 'codex-rollout-jsonl';
}

async function failedRun(conv: Conversation): Promise<CodexSignInRun | null> {
  if (!hasCodexRollout(conv)) return null;
  const rollout = await resolveCodexRolloutPath(conv.tmuxSession);
  return rollout ? readCodexSignInRun(rollout) : null;
}

function signInTime(deps: SignInResumeDeps): Promise<number | null> {
  return stat(deps.authPath ?? getNativeCodexAuthPath()).then((info) => info.mtimeMs, () => null);
}

function hostAnswer(outcome: HostOpOutcome): JsonResponse {
  const unreachable = () => refuse(503, 'session-unreachable', 'Overdeck could not continue. Send a message.');
  if (!outcome.ok) return unreachable();
  const { status, body } = outcome.response;
  if (status === 200) return jsonResponse({ ok: true });
  // A host that started before this op existed does not know it.
  if (status === 400) return refuse(409, 'session-too-old', 'This session is too old to continue. Send a message.');
  switch (body.code) {
    case 'turn-active':
    case 'turn-changed':
    case 'already-continued':
      return refuse(409, body.code, 'Codex is already working on it.');
    case 'work-may-have-begun':
      return refuse(409, body.code, 'The stopped turn may have done some work.');
    default:
      return unreachable();
  }
}

/** Continues the conversation's failed run. `confirmed` also continues a turn that may have done work. */
export async function resumeAfterSignIn(
  conv: Conversation,
  options: { confirmed: boolean },
  deps: SignInResumeDeps = {},
): Promise<JsonResponse> {
  // The refusals of a message, in the same order: this starts a turn too.
  const refusal = conversationWriteRefusal(conv) ?? shutdownDrainingRefusal();
  if (refusal) return refusal;
  if (isRewinding(conv.name)) return jsonResponse({ error: 'Rewinding conversation', code: 'rewinding', retryable: true }, { status: 409 });
  if (conv.status === 'ended') return jsonResponse({ error: 'Session has ended — start a new run to interact' }, { status: 422 });

  const run = await failedRun(conv);
  if (!run) return refuse(409, 'nothing-to-continue', 'Nothing is waiting for the Codex sign-in.');
  const signedInAt = await signInTime(deps);
  if (signedInAt === null || !(signedInAt > Date.parse(run.failedAt))) return refuse(409, 'sign-in-needed', 'Sign in to Codex first.');

  const post = deps.postHostOp
    ?? ((session: string, body: Record<string, unknown>) => postCodexHostOp(session, body, { overdeckHome: getOverdeckHome(), timeoutMs: HOST_OP_TIMEOUT_MS }));
  return hostAnswer(await post(conv.tmuxSession, {
    op: 'continue-after-sign-in',
    failedTurnId: run.failedTurnId,
    confirmed: options.confirmed,
    ...(conv.model ? { model: conv.model } : {}),
  }));
}

/** The write time of auth.json that the watch has already acted on. */
let handledSignIn: number | null = null;

async function continueByItself(conv: Conversation, signedInAt: number, deps: SignInResumeDeps, log: (message: string) => void): Promise<void> {
  const run = await failedRun(conv);
  if (!run || run.workMayHaveBegun) return;
  const failedAt = Date.parse(run.failedAt);
  if (!(failedAt < signedInAt) || Date.now() - failedAt > AUTOMATIC_MAX_AGE_MS) return;
  const { status } = await resumeAfterSignIn(conv, { confirmed: false }, deps);
  log(`[codex-sign-in] ${conv.name}: ${status === 200 ? 'continued' : `not continued (HTTP ${status})`}`);
}

/** Continues every waiting conversation once for each new write of auth.json. */
export async function tickSignInResume(deps: SignInResumeDeps = {}): Promise<void> {
  const log = deps.log ?? console.log;
  const signedInAt = await signInTime(deps);
  if (signedInAt === null || signedInAt === handledSignIn) return;
  if ((deps.isFrozen ?? isDeaconGloballyPaused)()) return;
  const raw = await readFile(deps.authPath ?? getNativeCodexAuthPath(), 'utf8').catch(() => null);
  if (classifyNativeCodexAuth(raw).status !== 'valid') return;

  handledSignIn = signedInAt;
  deps.onSignIn?.();
  for (const conv of listConversations()) {
    if (conv.status !== 'active' || !hasCodexRollout(conv)) continue;
    try {
      await continueByItself(conv, signedInAt, deps, log);
    } catch (error) {
      log(`[codex-sign-in] ${conv.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

export interface SignInResumeWatchDeps extends SignInResumeDeps {
  /** The tick to run; a test seam. */
  tick?: (deps: SignInResumeDeps) => Promise<void>;
}

/** Starts the watch; false in a peer dashboard, which shares the primary's conversations, and when it already runs. */
export function startSignInResumeWatch(deps: SignInResumeWatchDeps = {}): boolean {
  if (isPeerDashboardProcess() || timer) return false;
  let running = false;
  const runTick = () => {
    if (running) return;
    running = true;
    void (deps.tick ?? tickSignInResume)(deps)
      .catch((error: unknown) => console.warn('[codex-sign-in] tick failed:', error))
      .finally(() => { running = false; });
  };
  runTick();
  timer = setInterval(runTick, SIGN_IN_WATCH_MS);
  timer.unref?.();
  return true;
}

/** Stops the watch and forgets the sign-in it handled. */
export function stopSignInResumeWatch(): void {
  if (timer) clearInterval(timer);
  timer = null;
  handledSignIn = null;
}
