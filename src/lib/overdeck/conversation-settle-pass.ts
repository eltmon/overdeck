/**
 * One pass over the conversation threads, every 60 s (PAN-7712). It wakes a
 * settled thread when somebody wrote there since the settle: a person at once,
 * an agent or Overdeck when the message started work (`wroteSince`). Most
 * messages of a person wake at delivery already (`withMessageOrigin`); the pass
 * finds the text that was typed straight into a terminal.
 *
 * The database is asked first. A transcript is opened only for a thread that is
 * still in question, and only when it changed since the last look. A read that
 * fails, or liveness that is unknown, changes nothing: the next pass asks again.
 * The only state is what each last look saw, so a restart changes no answer.
 *
 * The host is src/dashboard/server/services/conversation-settle-service.ts.
 */
import { stat } from 'node:fs/promises';

import { withConcurrencyLimit } from '../concurrency.js';
import { isSupersededConversation } from './conversation-clear-chain.js';
import { groupByDisplayRoot } from './conversation-groups.js';
import type { getCachedMessages } from './conversation-reads.js';
import { listIdleClocks } from './conversation-triage-store.js';
import { wakeSettledRoot } from './conversation-wake.js';
import { wroteSince } from './conversation-wrote.js';
import { listConversations, type LegacyConversation } from './conversations.js';

const THREADS_AT_ONCE = 8;

/** What the last look at a member saw and answered. */
interface Look {
  path: string;
  size: number;
  mtimeMs: number;
  sinceMs: number;
  answer: 'person' | 'work' | null;
}

export type SettlePassLooks = Map<string, Look>;

export interface SettlePassDeps {
  now?: () => number;
  /** Live terminal session names; null when the backend did not answer. */
  listLiveSessions: () => Promise<ReadonlySet<string> | null>;
  resolveTranscript: (conv: LegacyConversation) => Promise<string | null>;
  /** Asked of live members only. Rejects when it cannot tell. */
  isWorking: (conv: LegacyConversation, transcript: string | null) => Promise<boolean>;
  readTranscript?: typeof getCachedMessages;
  looks?: SettlePassLooks;
  log?: (line: string) => void;
}

export interface SettlePassResult {
  /** Roots that left Settled. */
  woken: string[];
}

interface TranscriptFile {
  path: string;
  size: number;
  mtimeMs: number;
}

const processLooks: SettlePassLooks = new Map();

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

/** One pass. Never rejects for one thread: that thread stays as it is. */
export async function runConversationSettlePass(deps: SettlePassDeps): Promise<SettlePassResult> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console.log;
  const looks = deps.looks ?? processLooks;
  const result: SettlePassResult = { woken: [] };

  const clocks = listIdleClocks();
  const settled = [...groupByDisplayRoot(listConversations()).values()].flatMap((members) => {
    const settledAtMs = clocks.get(members[0]!.name)?.settledAtMs ?? null;
    return settledAtMs === null ? [] : [{ members, settledAtMs }];
  });
  const asked = new Set(settled.flatMap(({ members }) => members.map((member) => member.name)));
  for (const name of looks.keys()) if (!asked.has(name)) looks.delete(name);
  if (settled.length === 0) return result;

  const live = await deps.listLiveSessions();
  if (live === null) {
    log('[settle-pass] terminal sessions could not be listed; nothing changes in this pass');
    return result;
  }
  // A row that a /clear replaced no longer owns the session it shares with its successor.
  const isLive = (conv: LegacyConversation) => live.has(conv.tmuxSession) && !isSupersededConversation(conv);

  /** `wroteSince` of a live member, from the last look when nothing can have changed. */
  const wrote = async (conv: LegacyConversation, file: TranscriptFile, sinceMs: number): Promise<Look['answer']> => {
    const working = await deps.isWorking(conv, file.path);
    const last = looks.get(conv.name);
    if (!working && last && last.path === file.path && last.size === file.size && last.mtimeMs === file.mtimeMs && last.sinceMs === sinceMs) {
      return last.answer;
    }
    looks.delete(conv.name);
    const answer = await wroteSince({ session: conv.tmuxSession, transcript: file.path, live: true }, sinceMs, {
      working, nowMs: now(), ...(deps.readTranscript ? { read: deps.readTranscript } : {}),
    });
    looks.set(conv.name, { ...file, sinceMs, answer });
    return answer;
  };

  const wakeIfSomebodyWrote = async (members: readonly LegacyConversation[], settledAtMs: number): Promise<void> => {
    const root = members[0]!;
    for (const member of members.filter(isLive)) {
      try {
        const file = await transcriptOf(member, deps);
        if (file === null || file.mtimeMs <= settledAtMs) continue;
        if (await wrote(member, file, settledAtMs + 1) === null) continue;
      } catch (error) {
        log(`[settle-pass] ${member.name} could not be read: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (wakeSettledRoot(root.name, now(), settledAtMs)) result.woken.push(root.name);
      return;
    }
  };

  await withConcurrencyLimit(settled.map(({ members, settledAtMs }) => () => wakeIfSomebodyWrote(members, settledAtMs)), THREADS_AT_ONCE);
  return result;
}
