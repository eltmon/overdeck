/**
 * Starts the conversations that wait for their first start, and delivers their kept messages
 * (PAN-8169). It is the only thing that launches a waiting conversation.
 *
 * One from the simple view asks for the account first (PAN-8316), and nothing is checked or installed
 * until an account is signed in or a person chose one.
 *
 * It checks a waiting conversation every 5 s, starts what is missing, and shows what it waits for.
 * When nothing is missing it takes the start (`beginStartAttempt`), launches, claims the messages in
 * the moment before the paste, and finishes. At most one attempt per conversation runs here, and the
 * attempt token keeps every other process out.
 *
 * An attempt that ends without a clear delivery is **settled**: a claimed message is sent again only
 * when the session is stopped and its transcript has no user row. A launch that fails although
 * nothing is missing is tried three times.
 */
import type { ConversationStartWait, HarnessTranscriptKind } from '@overdeck/contracts';

import { getHarnessBehavior } from '../runtimes/behavior.js';
import { recordFirstMessageDelivery } from './conversation-first-message-delivery.js';
import { getConversationByName, setConversationClaudeSessionId, type LegacyConversation } from './conversations.js';
import { conversationLaunchContext } from './conversation-launch-context.js';
import { listStartMessages } from './conversation-scheduled-messages.js';
import type { startConversationRuntime, StartConversationRuntimeDeps } from './conversation-runtime.js';
import type { KeptStartEvidence } from './kept-start-evidence.js';
import {
  answerAccountQuestion,
  AWAITING_START_ASK_ACCOUNT,
  AWAITING_START_WAITING,
  beginStartAttempt,
  claimKeptMessages,
  failStart,
  finishStart,
  KEPT_MESSAGE_SEPARATOR,
  listWaitingStarts,
  ownsStartAttempt,
  releaseStart,
  takeOverStartAttempts,
  UNCHECKED_DELIVERY,
  type KeptStartWake,
  type StartProgram,
} from './kept-start.js';
import {
  accountWait,
  askWithin,
  checkStartReadiness,
  startFailedWait,
  startFailure,
  startingWait,
  uncheckedDeliveryWait,
  type StartReadinessDeps,
} from './start-readiness.js';
import { setStartWait } from './start-wait-registry.js';

type DeliverMessage = NonNullable<StartConversationRuntimeDeps['deliver']>;
type DeliveryResult = Awaited<ReturnType<DeliverMessage>>;

type ResumeStartCause = 'operator' | 'system';

/** `go`: the start goes on, with this program, or with the one of the row when it is null. */
export type StartAccountAnswer = { kind: 'ask' } | { kind: 'go'; program: StartProgram | null };

export interface KeptStartDriverDeps {
  readonly readiness: StartReadinessDeps;
  /** Which account a message from the simple view goes to (PAN-8316). */
  readonly startAccount: (conv: LegacyConversation) => Promise<StartAccountAnswer>;
  readonly startRuntime: typeof startConversationRuntime;
  readonly deliver: DeliverMessage;
  readonly stopRuntime: (conv: LegacyConversation) => Promise<void>;
  readonly sessionAlive: (conv: LegacyConversation) => Promise<boolean>;
  /** A launcher of this conversation exists, so its Claude session id may be used. */
  readonly launchedBefore: (conv: LegacyConversation) => boolean;
  readonly readEvidence: (conv: LegacyConversation, sent: readonly string[]) => Promise<KeptStartEvidence>;
  /** A kept text in the form its harness takes. Text that has the form already stays as it is. */
  readonly prepareText: (conv: LegacyConversation, text: string) => Promise<string>;
  /** Sends the next queued message now; it starts the session again when that is gone. */
  readonly deliverNext: (name: string) => Promise<unknown>;
  /** `operator`: a person resumed the conversation. `system`: Overdeck does it by itself. */
  readonly resume: (name: string, cause: ResumeStartCause) => Promise<unknown>;
  /** Runs one replacement of the conversation's pane at a time, also across processes. */
  readonly withPaneLock: <T>(conv: LegacyConversation, run: () => Promise<T>) => Promise<T>;
  readonly newSessionId: () => string;
  /** Overdeck shuts down: nothing starts, and a failed launch is not counted. */
  readonly isDraining: () => boolean;
  /** What a page shows for this conversation changed. */
  readonly notify: (name: string) => void;
  /** The conversation has started, and its message went out (PAN-8319). */
  readonly started: (name: string) => void;
  readonly now: () => number;
}

export interface KeptStartDriver {
  /** Look at this conversation now. `retry`: a person pressed Try again. */
  readonly wake: (name: string, wake?: KeptStartWake) => void;
  /** Boot: takes over what another process left, then watches every waiting conversation. */
  readonly start: () => void;
  readonly stop: () => void;
}

const CHECK_MS = 5_000;
/** How often a conversation is checked that has waited for a person this long. */
const SLOW_CHECK_MS = 30_000;
const SLOW_CHECK_AFTER_MS = 5 * 60_000;
/** The waits after the first and the second failed launch; the third one is final. */
const RETRY_DELAYS_MS = [5_000, 30_000];
/** One sign-in answer serves every conversation that is checked at the same time. */
const SIGN_IN_ANSWER_MS = 2_000;
const LANDING_WAIT_MS = 10_000;
const LANDING_POLL_MS = 500;

/** Transcript kinds whose agent is launched with the session id of the conversation. Claude Code refuses the id of a session that exists. */
const LAUNCHES_WITH_SESSION_ID: Record<HarnessTranscriptKind, boolean> = {
  'claude-jsonl': true,
  'ohmypi-jsonl': false,
  'codex-rollout-jsonl': false,
  'acp-jsonl': false,
  'kimi-wire-jsonl': false,
  'muse-jsonl': false,
  'prime-agent-jsonl': false,
};

interface Watched {
  /** The attempt this driver holds, also after an error left it unsettled. */
  token: string | null;
  nextAt: number;
  running: boolean;
  /** A wake that came while this conversation was being handled. */
  wokenAgain: boolean;
  retry: boolean;
  failures: number;
  needsPersonSince: number | null;
}

type Settled = 'delivered' | 'not-sent' | 'unknown' | 'not-ours';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The signed-in answers of the last two seconds. A project can sign in, so each folder has its own. */
function withSharedSignIn(deps: StartReadinessDeps): StartReadinessDeps {
  const answers = new Map<string, { at: number; answer: ReturnType<StartReadinessDeps['signInGap']> }>();
  return {
    ...deps,
    signInGap: (harness, model, folder) => {
      const key = [harness, model, folder.cwd, folder.issueId].join('\0');
      const known = answers.get(key);
      if (known && deps.now() - known.at < SIGN_IN_ANSWER_MS) return known.answer;
      const answer = deps.signInGap(harness, model, folder);
      answers.set(key, { at: deps.now(), answer });
      return answer;
    },
  };
}

export function createKeptStartDriver(deps: KeptStartDriverDeps): KeptStartDriver {
  const readiness = withSharedSignIn(deps.readiness);
  const watched = new Map<string, Watched>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const publish = (name: string, wait: ConversationStartWait | null): void => {
    if (setStartWait(name, wait)) deps.notify(name);
  };

  /** One timer for the conversation that is due next; none when nothing waits. */
  const schedule = (): void => {
    clearTimeout(timer);
    timer = undefined;
    if (stopped) return;
    const next = Math.min(...[...watched.values()].filter(({ running }) => !running).map(({ nextAt }) => nextAt));
    if (!Number.isFinite(next)) return;
    timer = setTimeout(runDue, Math.max(0, next - deps.now()));
    timer.unref?.();
  };

  const watch = (name: string): Watched => {
    let entry = watched.get(name);
    if (!entry) {
      entry = { token: null, nextAt: 0, running: false, wokenAgain: false, retry: false, failures: 0, needsPersonSince: null };
      watched.set(name, entry);
    }
    return entry;
  };

  const run = async (name: string, entry: Watched, step: () => Promise<number | null>): Promise<void> => {
    entry.running = true;
    entry.wokenAgain = false;
    let delay: number | null;
    try {
      delay = await step();
    } catch (error) {
      console.error(`[kept-start] ${name}: ${messageOf(error)}`);
      delay = CHECK_MS;
    }
    entry.running = false;
    // A new message must not use up the next try before its pause is over (PAN-8248).
    if (entry.wokenAgain && (entry.retry || entry.failures === 0)) entry.nextAt = 0;
    else if (delay === null) watched.delete(name);
    else entry.nextAt = deps.now() + delay;
    schedule();
  };

  function runDue(): void {
    for (const [name, entry] of watched) {
      if (!entry.running && entry.nextAt <= deps.now()) void run(name, entry, () => check(name, entry));
    }
    schedule();
  }

  /** When to look again at a conversation that waits for a person. */
  const personPace = (entry: Watched): number => {
    entry.needsPersonSince ??= deps.now();
    return deps.now() - entry.needsPersonSince >= SLOW_CHECK_AFTER_MS ? SLOW_CHECK_MS : CHECK_MS;
  };

  /** A person changed the account, stopped or archived the conversation while a check ran: its answer counts for nothing. */
  const changedSince = (before: LegacyConversation): boolean => {
    const now = getConversationByName(before.name);
    return now?.awaitingStart !== before.awaitingStart || now.harness !== before.harness || now.model !== before.model
      || now.status !== before.status || now.archivedAt !== before.archivedAt;
  };

  const askForAccount = async (conv: LegacyConversation, entry: Watched): Promise<number> => {
    const { name } = conv;
    const answer = await askWithin<StartAccountAnswer>(() => deps.startAccount(conv), { kind: 'ask' });
    if (changedSince(conv)) return 0;
    if (answer.kind === 'ask') {
      publish(name, accountWait());
      return personPace(entry);
    }
    entry.needsPersonSince = null;
    answerAccountQuestion(name, answer.program);
    publish(name, null);
    return 0;
  };

  /** Returns when to look again, or null when this driver has nothing more to do for it. */
  const check = async (name: string, entry: Watched): Promise<number | null> => {
    const conv = getConversationByName(name);
    if (!conv?.awaitingStart || conv.status !== 'active' || conv.archivedAt) {
      publish(name, null);
      return null;
    }
    if (deps.isDraining()) return CHECK_MS;
    if (entry.token !== null && ownsStartAttempt(name, entry.token)) return releaseUnsent(name, entry.token);
    if (conv.awaitingStart === AWAITING_START_ASK_ACCOUNT) return askForAccount(conv, entry);
    // Failed for good, a question that only a person ends, or the attempt of another process, which this one leaves alone.
    if (conv.awaitingStart !== AWAITING_START_WAITING) return null;

    const { retry } = entry;
    entry.retry = false;
    const answer = await checkStartReadiness(conv, readiness, { retry });
    if (changedSince(conv)) {
      entry.retry ||= retry;
      return 0;
    }
    if (!answer.ready) {
      publish(name, answer.wait);
      if (answer.wait.state !== 'needs-you') {
        entry.needsPersonSince = null;
        return CHECK_MS;
      }
      return personPace(entry);
    }
    entry.needsPersonSince = null;
    const token = beginStartAttempt(name, conv);
    if (token === null) return CHECK_MS;
    entry.token = token;
    publish(name, startingWait(conv.harness));
    return attempt(name, token, entry);
  };

  /** The claimed texts of the paste, joined, as they are stored and as they are pasted. */
  const joinedTexts = async (conv: LegacyConversation, texts: readonly string[]): Promise<{ stored: string; pasted: string }> => ({
    stored: texts.join(KEPT_MESSAGE_SEPARATOR),
    pasted: (await Promise.all(texts.map((text) => deps.prepareText(conv, text).catch(() => text)))).join(KEPT_MESSAGE_SEPARATOR),
  });

  const claimedTexts = (name: string): string[] =>
    listStartMessages(name).filter(({ status }) => status === 'sending').map(({ text }) => text);

  /** Finds out what became of an attempt. `not-sent` and `unknown` leave no session behind. */
  const settle = async (name: string, token: string): Promise<Settled> => {
    const conv = getConversationByName(name);
    if (!conv || !ownsStartAttempt(name, token)) return 'not-ours';
    const texts = claimedTexts(name);
    if (texts.length === 0) {
      await deps.stopRuntime(conv);
      return ownsStartAttempt(name, token) ? 'not-sent' : 'not-ours';
    }
    const { stored, pasted } = await joinedTexts(conv, texts);
    const evidence = () => deps.readEvidence(conv, [pasted, stored]);
    for (let waited = 0; waited < LANDING_WAIT_MS && await deps.sessionAlive(conv); waited += LANDING_POLL_MS) {
      if (await evidence() === 'delivered') return ownsStartAttempt(name, token) ? 'delivered' : 'not-ours';
      await sleep(LANDING_POLL_MS);
      if (!ownsStartAttempt(name, token)) return 'not-ours';
    }
    if (!ownsStartAttempt(name, token)) return 'not-ours';
    await deps.stopRuntime(conv);
    const last = await evidence();
    if (!ownsStartAttempt(name, token)) return 'not-ours';
    return last === 'absent' ? 'not-sent' : last;
  };

  /** Stops the session of an attempt that a stop or an archive ended. Another attempt's session stays. */
  const leave = async (name: string, token: string): Promise<null> => {
    const conv = getConversationByName(name);
    if (conv?.awaitingStart === token) await deps.stopRuntime(conv);
    if (getConversationByName(name)?.awaitingStart === token) publish(name, null);
    return null;
  };

  const finish = async (name: string, token: string): Promise<null> => {
    const rest = finishStart(name, token);
    publish(name, null);
    deps.started(name);
    if (rest > 0) await deps.deliverNext(name).catch((error: unknown) => console.warn(`[kept-start] ${name}: next message: ${messageOf(error)}`));
    return null;
  };

  /** The messages arrived, but no launch says that the session lives: it is resumed when it is gone (PAN-8248). */
  const finishDelivered = async (name: string, token: string, cause: ResumeStartCause): Promise<null> => {
    const hasRest = listStartMessages(name).some(({ status }) => status === 'pending');
    // First, because the resume of a conversation that still waits only wakes this driver.
    await finish(name, token);
    const conv = getConversationByName(name);
    // A message that is left resumes the session when it is delivered.
    if (!conv || hasRest || deps.isDraining() || await deps.sessionAlive(conv)) return null;
    await deps.resume(name, cause).catch((error: unknown) => console.warn(`[kept-start] ${name}: resume: ${messageOf(error)}`));
    return null;
  };

  const giveUp = (name: string, token: string, reason: string, wait: ConversationStartWait): null => {
    failStart(name, token, reason);
    publish(name, wait);
    return null;
  };

  const attempt = async (name: string, token: string, entry: Watched): Promise<number | null> => {
    let conv = getConversationByName(name)!;
    try {
      if (claimedTexts(name).length > 0) return await settleOlderClaim(conv, token);

      if (deps.launchedBefore(conv)) {
        await deps.stopRuntime(conv);
        const namesItsSession = LAUNCHES_WITH_SESSION_ID[getHarnessBehavior(conv.harness).transcriptKind];
        if (namesItsSession && ownsStartAttempt(name, token)) setConversationClaudeSessionId(name, deps.newSessionId());
        conv = getConversationByName(name) ?? conv;
      }
      if (!ownsStartAttempt(name, token)) return await leave(name, token);

      const result = await launch(conv, token);
      if (!ownsStartAttempt(name, token)) return await leave(name, token);
      if (result.ok) {
        entry.failures = 0;
        return await finish(name, token);
      }
      return await afterFailure(conv, token, entry, result.error);
    } catch (error) {
      return await afterFailure(conv, token, entry, messageOf(error));
    }
  };

  /** Settles an attempt and does what its result asks for. */
  const conclude = async (
    name: string,
    token: string,
    notSent: () => number | null,
    cause: ResumeStartCause = 'system',
  ): Promise<number | null> => {
    switch (await settle(name, token)) {
      case 'delivered':
        return finishDelivered(name, token, cause);
      case 'not-sent':
        return notSent();
      case 'unknown':
        return giveUp(name, token, UNCHECKED_DELIVERY, uncheckedDeliveryWait());
      case 'not-ours':
        return leave(name, token);
    }
  };

  /** An attempt that is over, for example of a process that is gone: its messages go out again when they did not arrive. */
  const releaseUnsent = (name: string, token: string, cause?: ResumeStartCause): Promise<number | null> =>
    conclude(name, token, () => {
      releaseStart(name, token);
      return 0;
    }, cause);

  /** A stop hit an earlier attempt between its claim and its answer, and a person resumed. */
  const settleOlderClaim = (conv: LegacyConversation, token: string): Promise<number | null> =>
    releaseUnsent(conv.name, token, 'operator');

  const launch = async (conv: LegacyConversation, token: string): Promise<{ ok: true } | { ok: false; error: string }> => {
    const { name } = conv;
    let delivery: DeliveryResult | null = null;
    const deliver: DeliverMessage = async (session, _text, caller, method, options) => {
      const claimed = claimKeptMessages(name, token).map(({ text }) => text);
      const { pasted } = await joinedTexts(conv, claimed);
      // The messages were all cancelled. Kimi Code still gets its context.
      if (!pasted && !options?.kimiContext) return { ok: true, path: 'tmux' };
      if (!ownsStartAttempt(name, token)) throw new Error('The start was stopped before its message was sent');
      delivery = await deps.deliver(session, pasted, caller, method, options);
      return delivery;
    };
    const result = await deps.startRuntime({
      conv,
      tmuxSession: conv.tmuxSession,
      cwd: conv.cwd,
      claudeSessionId: conv.claudeSessionId ?? deps.newSessionId(),
      model: conv.model ?? undefined,
      effort: conv.effort ?? undefined,
      issueId: conv.issueId ?? undefined,
      harness: conv.harness ?? 'claude-code',
      launchContext: conversationLaunchContext(conv),
      message: listStartMessages(name).map(({ text }) => text).join(KEPT_MESSAGE_SEPARATOR),
    }, {
      deliver,
      // Check, close and launch in one turn: a start that was replaced never closes the pane of the newer one.
      placePane: (place) => deps.withPaneLock(conv, async () => {
        if (!ownsStartAttempt(name, token)) throw new Error('The start was stopped before its session was opened');
        return place();
      }),
      // Settling reads the transcript first, and it stops the session itself.
      stop: async () => undefined,
      recordFailure: () => undefined,
      recordFirstMessage: async (...args) => {
        if (delivery !== null) await recordFirstMessageDelivery(...args); // an empty start has no message to miss
      },
    });
    const sent = delivery as DeliveryResult | null;
    if (result.ok && sent && !sent.ok) return { ok: false, error: `The first message was not delivered: ${sent.failure ?? 'unknown failure'}` };
    return result;
  };

  const afterFailure = (conv: LegacyConversation, token: string, entry: Watched, reason: string): Promise<number | null> => {
    const { name } = conv;
    console.error(`[kept-start] ${name}: start failed: ${reason}`);
    return conclude(name, token, () => {
      const delay = deps.isDraining() ? CHECK_MS
        : startFailure(conv.harness, reason).final ? undefined : RETRY_DELAYS_MS[entry.failures++];
      if (delay === undefined) {
        entry.failures = 0;
        return giveUp(name, token, reason, startFailedWait(conv.harness, reason));
      }
      releaseStart(name, token);
      return delay;
    });
  };

  return {
    wake: (name, wake = {}) => {
      const entry = watch(name);
      if (wake.otherProgram) entry.failures = 0;
      // A new message must not use up the next try before its pause is over.
      if (entry.failures > 0 && !wake.retry) return;
      entry.nextAt = 0;
      entry.wokenAgain = true;
      entry.retry ||= wake.retry === true;
      schedule();
    },
    start: () => {
      for (const { name, token } of takeOverStartAttempts()) {
        const entry = watch(name);
        entry.token = token;
        void run(name, entry, () => releaseUnsent(name, token));
      }
      for (const name of listWaitingStarts()) watch(name);
      schedule();
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
