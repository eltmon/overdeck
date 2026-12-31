/**
 * PAN-8132 D-6: a message sent before setup is done is kept and sent when it is.
 *
 * Only for a conversation the operator started, because only a person sees the button. Everybody else
 * (triggers, delegation, agents, linked machines, lanes) gets the spawn error at once and reads it.
 *
 * The message is on the row (`conversation-setup-store.ts`), so it survives a restart of the
 * dashboard; the wait itself is a loop in this process, which `resumeSetupWaits` starts again.
 * While it runs, the session counts as mid-respawn, so no sweep ends the row for having no session.
 */
import { getEventStore } from '../../dashboard/server/event-store.js';
import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import { markRespawnPending } from '../../dashboard/server/services/pending-respawn.js';
import { CODING_AGENT_SETUP } from '../coding-agent-readiness.js';
import { launchModelId } from '../model-validation.js';
import { conversationLaunchContext } from './conversation-launch-context.js';
import { findSetupBlocker } from './conversation-setup-blocker.js';
import { claimSetupMessages, keepForSetup, listSetupWaits, readSetupWait, updateSetupBlocker, type SetupBlocker } from './conversation-setup-store.js';
import type { StartConversation, StartConversationRuntimeInput } from './conversation-start-types.js';
import { getConversationByName, updateSpawnError, type LegacyConversation as Conversation } from './conversations.js';

const LOOK_AGAIN_MS = 3_000;
/** Herdr starts again after a restart of the computer; a resume waits that long for it. */
const RESUME_WAIT_MS = 60_000;

export interface SetupWaitDeps {
  /** Test seam: no test computer has all the tools. */
  findBlocker?: typeof findSetupBlocker;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isOpen = (conv: Conversation | null): conv is Conversation => conv?.status === 'active' && !conv.archivedAt;

function announce(name: string): void {
  getEventStore().emitOnly({ type: 'conversation.created', timestamp: new Date().toISOString(), payload: { conversationName: name } });
}

const startingAfterWait = new Set<string>();
/** The user said Start anyway: Claude Code has a sign-in that Overdeck cannot see. */
const startsWithoutSignIn = new Set<string>();

/** The wait is over and the session is on its way up. A list row says so, because it may be hours old by now. */
export function isStartingAfterSetup(name: string): boolean {
  return startingAfterWait.has(name);
}

/** A check that breaks is no blocker: the start then names the fault. */
async function lookForBlocker(conv: Conversation, deps: SetupWaitDeps, signIn = true): Promise<SetupBlocker | null> {
  try {
    return await (deps.findBlocker ?? findSetupBlocker)({ harness: conv.harness ?? 'claude-code', model: conv.model, signIn, cwd: conv.cwd, issueId: conv.issueId ?? undefined });
  } catch (error) {
    console.warn(`[setup-wait] ${conv.name}: could not check the setup; starting anyway: ${errorText(error)}`);
    return null;
  }
}

function inputFromRow(conv: Conversation, message: string): StartConversationRuntimeInput {
  if (!conv.claudeSessionId) throw new Error('The conversation has no session id.');
  return {
    conv,
    tmuxSession: conv.tmuxSession,
    cwd: conv.cwd,
    claudeSessionId: conv.claudeSessionId,
    model: conv.model ? launchModelId(conv.model) : undefined,
    effort: conv.effort ?? undefined,
    issueId: conv.issueId ?? undefined,
    harness: conv.harness ?? 'claude-code',
    launchContext: conversationLaunchContext(conv),
    message,
  };
}

/** Starts the conversation, or keeps its message until it can start. Never rejects. */
export async function startWhenReady(input: StartConversationRuntimeInput, start: StartConversation, deps: SetupWaitDeps = {}): Promise<void> {
  const { conv, tmuxSession, message } = input;
  if (conv.startedBy !== 'operator') return start(input);
  const respawn = markRespawnPending(tmuxSession);
  try {
    const blocker = await lookForBlocker(conv, deps);
    // The check can take seconds, and the operator may have stopped the conversation meanwhile.
    if (!isOpen(getConversationByName(conv.name))) return;
    if (!blocker) return await start(input);
    keepForSetup(conv.name, blocker, message);
    console.log(`[setup-wait] ${conv.name}: message kept, waiting for ${blocker.agent ?? 'setup'} (${blocker.blocker})`);
    announce(conv.name);
    await sleep(LOOK_AGAIN_MS);
    await waitAndStart(conv.name, start, deps);
  } catch (error) {
    recordFailure(conv.name, error);
  } finally {
    respawn.done();
  }
}

/** Ends without a start when the conversation was stopped or archived: its messages went with that. */
async function waitAndStart(name: string, start: StartConversation, deps: SetupWaitDeps): Promise<void> {
  for (;;) {
    const conv = getConversationByName(name);
    if (!isOpen(conv) || !readSetupWait(name)) {
      startsWithoutSignIn.delete(name);
      return;
    }
    const blocker = await lookForBlocker(conv, deps, !startsWithoutSignIn.has(name));
    if (blocker) {
      if (updateSetupBlocker(name, blocker)) announce(name);
      await sleep(LOOK_AGAIN_MS);
      continue;
    }
    const messages = claimSetupMessages(name);
    if (!messages) return;
    startsWithoutSignIn.delete(name);
    startingAfterWait.add(name);
    try {
      announce(name);
      await start(inputFromRow(conv, messages.join('\n\n')));
    } finally {
      startingAfterWait.delete(name);
      announce(name);
    }
    return;
  }
}

function recordFailure(name: string, error: unknown): void {
  console.error(`[setup-wait] ${name}: ${errorText(error)}`);
  try {
    claimSetupMessages(name); // nothing looks again, so the row must not say that it waits
    updateSpawnError(name, errorText(error));
    announce(name);
  } catch (writeError) {
    console.error(`[setup-wait] ${name}: could not record the failure: ${errorText(writeError)}`);
  }
}

/** After a dashboard start: wait on for every conversation that waited. The sessions are marked before this returns. */
export function resumeSetupWaits(start: StartConversation, deps: SetupWaitDeps = {}): void {
  for (const name of listSetupWaits().keys()) {
    const conv = getConversationByName(name);
    if (!conv) continue;
    const respawn = markRespawnPending(conv.tmuxSession);
    void waitAndStart(name, start, deps)
      .catch((error: unknown) => recordFailure(name, error))
      .finally(respawn.done);
  }
}

function refusalText({ blocker, agent }: SetupBlocker): string {
  const label = CODING_AGENT_SETUP.find((setup) => setup.prerequisiteId === agent)?.label ?? 'The coding agent';
  if (blocker === 'tools') return 'Overdeck is still setting up. Try again when that is done.';
  if (blocker === 'coding-agent') return `${label} is not installed yet. Install it on Home, then resume the conversation.`;
  return `Sign in to ${label} to go on.`;
}

/**
 * D-8: why a stopped conversation cannot resume now, or null. A resume keeps no message, so nothing is
 * stored. A missing sign-in does not stop it: Claude Code then says so in the conversation itself.
 * `withoutSignIn` is the button Start anyway of a waiting one, which then starts with its kept message.
 */
export async function setupRefusal(conv: Conversation, withoutSignIn = false, deps: SetupWaitDeps = {}): Promise<ReturnType<typeof jsonResponse> | null> {
  const refuse = (blocker: SetupBlocker) => jsonResponse({ error: refusalText(blocker), code: 'setup-needed' }, { status: 409 });
  // It has not started yet and does so by itself; a second start would send its message to nobody.
  const waiting = readSetupWait(conv.name);
  if (waiting?.blocker === 'sign-in' && withoutSignIn) {
    startsWithoutSignIn.add(conv.name);
    return jsonResponse({ success: true, starting: true }, { status: 202 });
  }
  if (waiting) return refuse(waiting);
  const until = Date.now() + RESUME_WAIT_MS;
  for (;;) {
    const blocker = await lookForBlocker(conv, deps, false);
    if (!blocker) return null;
    if (blocker.blocker !== 'tools' || Date.now() >= until) return refuse(blocker);
    await sleep(LOOK_AGAIN_MS);
  }
}
