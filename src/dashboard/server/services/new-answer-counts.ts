/**
 * PAN-7670: how many answers of a conversation are new, for its row in the list.
 *
 * The list never waits for a count: `stampNewAnswerCounts` adds what is in memory and starts a round in the
 * background for the conversations with activity after their last count. A restart counts them again.
 */
import { countQuestions, type HarnessTranscriptKind } from '@overdeck/contracts';
import { getHarnessBehavior } from '../../../lib/runtimes/behavior.js';
import { answersBaseline } from '../../../lib/overdeck/conversation-seen-answers.js';
import { canBeUnread } from '../../../lib/overdeck/conversation-read-state.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { readConversationQuestions } from './conversation/questions.js';

const ROUND_CONVERSATIONS = 50;
const ROUND_READERS = 2;
const RETRY_MS = 60_000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

interface CountedRow {
  name: string;
  origin?: unknown;
  harness?: unknown;
  isWorking?: unknown;
  lastActivityAt?: unknown;
}

interface Counted {
  /** Undefined until a read worked. */
  count: number | undefined;
  /** When the read of the count started (epoch ms). */
  at: number;
  /** After a read that failed: not before this time. */
  retryAt?: number;
}

const counts = new Map<string, Counted>();
const running = new Set<string>();
/** Asked for again while its count was running: that count may be too old. */
const again = new Set<string>();
let roundRunning = false;

async function readCount(name: string): Promise<number> {
  const conv = getConversationByName(name);
  if (!conv || !canBeUnread(conv)) return 0;
  let questions = await readConversationQuestions(conv);
  // Each step of a first index is a job of its own, so an open conversation gets its turn between two steps.
  while (!questions.complete) questions = await readConversationQuestions(conv);
  return countQuestions(questions.rows).fresh;
}

/** Counts one conversation now, for example after a report of seen answers. Never rejects. */
export async function recountNewAnswers(name: string): Promise<void> {
  if (running.has(name)) {
    again.add(name);
    return;
  }
  running.add(name);
  try {
    do {
      again.delete(name);
      const at = Date.now();
      let next: Counted;
      try {
        next = { count: await readCount(name), at };
      } catch (error) {
        console.warn(`[new-answer-counts] could not count ${name}:`, error);
        const last = counts.get(name);
        next = { count: last?.count, at: last?.at ?? 0, retryAt: at + RETRY_MS };
      }
      if (!again.has(name)) counts.set(name, next);
    } while (again.has(name));
  } finally {
    running.delete(name);
  }
}

/** **Mark as read**: the next list says so, also while the conversation is counted again. */
export function clearNewAnswers(name: string): void {
  counts.set(name, { count: 0, at: Date.now() });
  void recountNewAnswers(name);
}

async function countRound(names: readonly string[]): Promise<void> {
  const queue = names.values();
  const reader = async (): Promise<void> => {
    for (const name of queue) await recountNewAnswers(name);
  };
  await Promise.all(Array.from({ length: ROUND_READERS }, reader));
}

const activityOf = (row: CountedRow): number => (typeof row.lastActivityAt === 'string' ? Date.parse(row.lastActivityAt) : Number.NaN);

/** Which transcripts are read on from where the last read ended. The others are counted when their turn is over (PAN-4562 table, not a harness branch). */
const COUNTED_WHILE_WORKING: Record<HarnessTranscriptKind, boolean> = {
  'claude-jsonl': true,
  'ohmypi-jsonl': false,
  'codex-rollout-jsonl': false,
  'acp-jsonl': false,
  'kimi-wire-jsonl': false,
  'muse-jsonl': false,
  'prime-agent-jsonl': false,
};

const waitsForTurnEnd = (row: CountedRow): boolean =>
  row.isWorking === true && !COUNTED_WHILE_WORKING[getHarnessBehavior(row.harness as Parameters<typeof getHarnessBehavior>[0]).transcriptKind];

const isDue = (counted: Counted | undefined, activity: number): boolean =>
  !counted || (activity > counted.at && Date.now() >= (counted.retryAt ?? 0));

function startRound(rows: readonly CountedRow[]): void {
  if (roundRunning) return;
  const oldest = Date.now() - MAX_AGE_MS;
  const due = rows.filter((row) => {
    const activity = activityOf(row);
    return row.origin === 'local' && activity > oldest && isDue(counts.get(row.name), activity) && !waitsForTurnEnd(row);
  });
  if (due.length === 0) return;
  const baseline = answersBaseline();
  if (baseline === null) return;
  const names = due.filter((row) => activityOf(row) > baseline).slice(0, ROUND_CONVERSATIONS).map((row) => row.name);
  if (names.length === 0) return;
  roundRunning = true;
  void countRound(names).finally(() => { roundRunning = false; });
}

/** Copies of the local rows that were counted, with `newAnswerCount`. */
export function stampNewAnswerCounts<T extends CountedRow>(rows: readonly T[]): Array<T & { newAnswerCount?: number }> {
  startRound(rows);
  return rows.map((row) => {
    const counted = row.origin === 'local' ? counts.get(row.name) : undefined;
    return counted?.count === undefined ? row : { ...row, newAnswerCount: counted.count };
  });
}

export function _resetNewAnswerCountsForTests(): void {
  counts.clear();
  running.clear();
  again.clear();
  roundRunning = false;
}
