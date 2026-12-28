/**
 * One pass over the conversation threads, every 60 s (PAN-7712). It wakes a
 * settled thread when somebody wrote there since the settle: a person at once,
 * an agent or Overdeck when the message started work (`wroteSince`). Most
 * messages of a person wake at delivery already (`withMessageOrigin`); the pass
 * finds the text that was typed straight into a terminal.
 *
 * Then it settles a thread whose pull requests are all finished and where
 * nothing goes on: no watch, no turn, compaction, background task or worker,
 * nobody wrote since the last finish, and no question waits. This is a rule over
 * stored facts, so a thread that was busy at the merge settles in a later pass.
 *
 * While a merged issue of the thread needs a person (`issueNeedOf`), no merge
 * settles it, and one that a merge settled wakes. The wake restarts the clock
 * that the merge rule compares with, so one problem wakes a thread only once.
 *
 * The database is asked first. A transcript is opened only for a thread that is
 * still in question, and only when it changed since the last look. A read that
 * fails, or liveness that is unknown, changes nothing: the next pass asks again.
 * The only state is what each last look saw, so a restart changes no answer.
 *
 * The host is src/dashboard/server/services/conversation-settle-service.ts.
 */
import { stat } from 'node:fs/promises';

import type { PullRequestLink } from '@overdeck/contracts';

import { withConcurrencyLimit } from '../concurrency.js';
import { isFlywheelConversationName } from '../flywheel/constants.js';
import { isConversationsAutoSettleOnMerge } from './control-settings.js';
import { isSupersededConversation } from './conversation-clear-chain.js';
import { finishedPullRequests } from './conversation-finished-prs.js';
import { groupByDisplayRoot, ownMembersOf } from './conversation-groups.js';
import { issueNeedOf } from './conversation-issue-need.js';
import { listPullRequestLinksForConversations } from './conversation-pull-requests.js';
import type { getCachedMessages } from './conversation-reads.js';
import { autoSettlesOnMerge, listConversationTriage, listIdleClocks, type IdleClock } from './conversation-triage-store.js';
import { settleMergedRoot, wakeSettledRoot } from './conversation-wake.js';
import { isFinishNotice, wroteSince, type WroteAnswer } from './conversation-wrote.js';
import { listConversations, type LegacyConversation } from './conversations.js';
import { hasTypedMessageSince } from './message-origins.js';
import { listPullRequestWatches } from './pull-request-watches.js';

const THREADS_AT_ONCE = 8;

/** What the last look at a member saw and answered. */
interface Look {
  path: string;
  size: number;
  mtimeMs: number;
  sinceMs: number;
  ignore: ((text: string) => boolean) | undefined;
  answer: WroteAnswer;
}

export type SettlePassLooks = Map<string, Look>;

export interface SettlePassDeps {
  now?: () => number;
  /** Live terminal session names; null when the backend did not answer. */
  listLiveSessions: () => Promise<ReadonlySet<string> | null>;
  resolveTranscript: (conv: LegacyConversation) => Promise<string | null>;
  /** Asked of live members only. Rejects when it cannot tell. */
  isWorking: (conv: LegacyConversation, transcript: string | null) => Promise<boolean>;
  /** Whether a live member compacts or has a background task. Rejects when it cannot tell. */
  hasOpenWork: (conv: LegacyConversation, transcript: string) => Promise<boolean>;
  /** The parents, in lower case, of workers that run without a report. */
  listOpenWorkerParents: (live: ReadonlySet<string>) => Promise<ReadonlySet<string>>;
  /** Names with a question, a permission prompt or a plan that waits for the user; null when unknown. */
  listWaitingNames: (live: ReadonlySet<string>) => Promise<ReadonlySet<string> | null>;
  readTranscript?: typeof getCachedMessages;
  looks?: SettlePassLooks;
  log?: (line: string) => void;
}

export interface SettlePassResult {
  /** Roots that left Settled. */
  woken: string[];
  /** Roots that a finished pull request settled. */
  settled: string[];
}

interface TranscriptFile {
  path: string;
  size: number;
  mtimeMs: number;
}

const processLooks: SettlePassLooks = new Map();

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function transcriptOf(conv: LegacyConversation, deps: SettlePassDeps): Promise<TranscriptFile | null> {
  const path = await deps.resolveTranscript(conv);
  if (path === null) return null;
  try {
    const { size, mtimeMs } = await stat(path);
    return { path, size, mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** The finish time of the thread's last pull request, or null when the database already says that no merge settles it. */
function finishToSettleBy(
  members: readonly LegacyConversation[],
  links: readonly PullRequestLink[],
  clock: IdleClock,
): number | null {
  const finished = finishedPullRequests(links);
  const finishedAtMs = finished?.[0]?.finishedAtMs;
  // The end of a snooze opens a thread, like an unsettle, but it writes nothing.
  const openedAtMs = Math.max(clock.idleResetAtMs ?? 0, clock.snoozedUntilMs ?? 0);
  if (finishedAtMs === undefined || openedAtMs >= finishedAtMs || issueNeedOf(links)) return null;
  return hasTypedMessageSince(members.map((member) => member.tmuxSession), finishedAtMs) ? null : finishedAtMs;
}

/** An unsettled thread that a merge may settle at all. `listConversations` leaves agents out already. */
function mayMergeSettle(members: readonly LegacyConversation[], clock: IdleClock | undefined): boolean {
  const root = members[0]!;
  return clock !== undefined && clock.settledAtMs === null
    && !isFlywheelConversationName(root.name)
    && !members.some((member) => member.releasedTo || (member.forkStatus && member.forkStatus !== 'failed'));
}

/** The first call asks, the others in the same pass get its answer. */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => (answer ??= read());
}

/** One pass. Never rejects for one thread: that thread stays as it is. */
export async function runConversationSettlePass(deps: SettlePassDeps): Promise<SettlePassResult> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console.log;
  const looks = deps.looks ?? processLooks;
  const result: SettlePassResult = { woken: [], settled: [] };

  const clocks = listIdleClocks();
  const threads = [...groupByDisplayRoot(listConversations()).values()];
  const open = threads.filter((members) => mayMergeSettle(members, clocks.get(members[0]!.name)));
  const byMerge = threads.filter((members) => clocks.get(members[0]!.name)?.settleReason === 'merge');
  const linksByName = listPullRequestLinksForConversations([...open, ...byMerge].flatMap((members) => ownMembersOf(members).map((member) => member.name)));
  const linksOf = (members: readonly LegacyConversation[]) => ownMembersOf(members).flatMap((member) => linksByName.get(member.name) ?? []);

  for (const members of byMerge) {
    const { name } = members[0]!;
    if (issueNeedOf(linksOf(members)) && wakeSettledRoot(name, now(), clocks.get(name)!.settledAtMs!)) result.woken.push(name);
  }
  const settled = threads.flatMap((members) => {
    const { name } = members[0]!;
    const settledAtMs = clocks.get(name)?.settledAtMs ?? null;
    return settledAtMs === null || result.woken.includes(name) ? [] : [{ members, settledAtMs }];
  });
  const dated = open.flatMap((members) => {
    const finishedAtMs = finishToSettleBy(members, linksOf(members), clocks.get(members[0]!.name)!);
    return finishedAtMs === null ? [] : [{ members, finishedAtMs }];
  });
  const triage = listConversationTriage(dated.map(({ members }) => members[0]!.name));
  const globalEnabled = isConversationsAutoSettleOnMerge();
  const finished = dated.filter(({ members }) => autoSettlesOnMerge(triage.get(members[0]!.name)?.autoSettleOverride ?? 'inherit', globalEnabled));

  const asked = new Set([...settled, ...finished].flatMap(({ members }) => members.map((member) => member.name)));
  for (const name of looks.keys()) if (!asked.has(name)) looks.delete(name);
  if (asked.size === 0) return result;

  const live = await deps.listLiveSessions();
  if (live === null) {
    log('[settle-pass] terminal sessions could not be listed; nothing changes in this pass');
    return result;
  }
  // A row that a /clear replaced no longer owns the session it shares with its successor.
  const isLive = (conv: LegacyConversation) => live.has(conv.tmuxSession) && !isSupersededConversation(conv);
  const watches = once(() => listPullRequestWatches());
  const openWorkerParents = once(() => deps.listOpenWorkerParents(live));
  const waitingNames = once(() => deps.listWaitingNames(live));

  /** `wroteSince`, from the last look when nothing can have changed. */
  const wrote = async (
    conv: LegacyConversation, file: TranscriptFile, sinceMs: number, working: boolean, ignore?: (text: string) => boolean,
  ): Promise<WroteAnswer> => {
    const last = looks.get(conv.name);
    if (!working && last && last.path === file.path && last.size === file.size && last.mtimeMs === file.mtimeMs
      && last.sinceMs === sinceMs && last.ignore === ignore) {
      return last.answer;
    }
    looks.delete(conv.name);
    const answer = await wroteSince({ session: conv.tmuxSession, transcript: file.path, live: isLive(conv) }, sinceMs, {
      working, nowMs: now(), ...(ignore ? { ignore } : {}), ...(deps.readTranscript ? { read: deps.readTranscript } : {}),
    });
    looks.set(conv.name, { ...file, sinceMs, ignore, answer });
    if (answer === 'unknown') log(`[settle-pass] ${conv.name} stays as it is: the part of its transcript that was read starts after ${new Date(sinceMs).toISOString()}`);
    return answer;
  };

  const wakeIfSomebodyWrote = async (members: readonly LegacyConversation[], settledAtMs: number): Promise<void> => {
    const root = members[0]!;
    for (const member of members.filter(isLive)) {
      try {
        const file = await transcriptOf(member, deps);
        if (file === null || file.mtimeMs <= settledAtMs) continue;
        const answer = await wrote(member, file, settledAtMs + 1, await deps.isWorking(member, file.path));
        if (answer === null || answer === 'unknown') continue;
      } catch (error) {
        log(`[settle-pass] ${member.name} could not be read: ${message(error)}`);
        continue;
      }
      if (wakeSettledRoot(root.name, now(), settledAtMs)) result.woken.push(root.name);
      return;
    }
  };

  /** What still goes on in a thread whose pull requests are finished. Cheapest question first; throws when one has no answer. */
  const isBusy = async (members: readonly LegacyConversation[], finishedAtMs: number): Promise<boolean> => {
    const names = new Set(members.flatMap((member) => [member.name.toLowerCase(), member.tmuxSession.toLowerCase()]));
    if ((await watches()).some((watch) => names.has(watch.agentId.toLowerCase()))) return true;

    const files = new Map<LegacyConversation, TranscriptFile | null>();
    for (const member of members) {
      const file = await transcriptOf(member, deps);
      files.set(member, file);
      if (!isLive(member)) continue;
      if (file === null) throw new Error(`${member.name} is live but has no transcript`);
      if (await deps.isWorking(member, file.path) || await deps.hasOpenWork(member, file.path)) return true;
    }
    const parents = await openWorkerParents();
    if ([...names].some((name) => parents.has(name))) return true;

    for (const [member, file] of files) {
      if (file === null || file.mtimeMs < finishedAtMs) continue;
      // 'unknown' holds the settle too.
      if (await wrote(member, file, finishedAtMs, false, isFinishNotice) !== null) return true;
    }

    const waiting = await waitingNames();
    if (waiting === null) throw new Error('the pending questions could not be read');
    return members.some((member) => waiting.has(member.name));
  };

  const settleIfFinished = async (members: readonly LegacyConversation[], finishedAtMs: number): Promise<void> => {
    const root = members[0]!;
    try {
      if (await isBusy(members, finishedAtMs)) return;
    } catch (error) {
      log(`[settle-pass] ${root.name} stays open: ${message(error)}`);
      return;
    }
    // A message can have arrived while the questions above waited. No await from here on.
    if (hasTypedMessageSince(members.map((member) => member.tmuxSession), finishedAtMs)) return;
    if (settleMergedRoot(root.name, finishedAtMs, now())) result.settled.push(root.name);
  };

  await withConcurrencyLimit(settled.map(({ members, settledAtMs }) => () => wakeIfSomebodyWrote(members, settledAtMs)), THREADS_AT_ONCE);
  await withConcurrencyLimit(finished.map(({ members, finishedAtMs }) => () => settleIfFinished(members, finishedAtMs)), THREADS_AT_ONCE);
  return result;
}
