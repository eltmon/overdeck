/**
 * The countdown of the approval gate (PAN-8246): the messages of a person the owner chose go on by themselves
 * after some seconds, unless the owner stops them.
 *
 * One pass starts and stops every countdown. It looks at the rows and not at events, so a crash between two steps
 * heals one second later. The deadline is an absolute time in the row; nothing counts in memory.
 *
 * - A rule belongs to a door, an account there and the id of a writer, never to a name.
 * - What needs a decision never counts: an answer, a message without a project, one whose files are not there, one
 *   that the owner stopped, and one whose delivery failed.
 * - Messages of one person that start together end `seconds` apart, oldest first. One that starts later gets its full
 *   time, and never ends before one that counts already. Every text names the real length.
 * - Nobody looked at the clock for more than 10 seconds: the computer slept or Overdeck was off. A deadline that
 *   passed then was no time for the owner, so its countdown starts again in full. One that is still ahead stays.
 *
 * At zero the message goes through `deliver` of the gate, as after a press. This module gives nothing to a route.
 */
import { countdownWords } from '@overdeck/contracts';

import {
  clearForeignCountdown,
  failForeignCountdown,
  type ForeignMessagePerson,
  type ForeignMessageRecord,
  getForeignMessage,
  getForeignMessageSetting,
  hasCountdownWork,
  listForeignMessagePeople,
  listLiveForeignMessages,
  setForeignMessageSetting,
  startForeignCountdown,
  takeBackForeignCountdownText,
} from '../../../lib/overdeck/foreign-message-records.js';

/** The time between two passes after which the owner may not have seen a countdown. */
export const AWAY_AFTER_MS = 10_000;

const PAUSED = 'automatic_paused';

/** What the writer reads of a countdown. */
export const COUNTDOWN_TEXT = {
  goesOn: (owner: string, words: string) => `Your message goes on in ${words} unless ${owner} stops it. No model has read it.`,
  // It may have arrived before it waited again, so this says nothing about a model.
  waitsNow: (owner: string) => `Your message waits for ${owner}'s approval now.`,
  wentOn: 'Your message went on automatically. Overdeck works on it now.',
} as const;

export function isAutomaticPaused(): boolean {
  return getForeignMessageSetting(PAUSED) === '1';
}

export function setAutomaticPaused(paused: boolean): void {
  setForeignMessageSetting(PAUSED, paused ? '1' : '0');
}

export interface CountdownDeps {
  now(): number;
  /** The account of the writer at the door; null while the door is not there. */
  account(record: ForeignMessageRecord): string | null;
  /** The card shows every file, or there is none. */
  filesReady(record: ForeignMessageRecord): boolean;
  /** Sends the entry whose countdown ends at `automaticAtMs`. Gives why it did not, or null. */
  deliver(record: ForeignMessageRecord, automaticAtMs: number): Promise<string | null>;
  /** The status is for a service that shows it in one line (`GateDoor.status`). */
  tell(record: ForeignMessageRecord, text: string, status: 'waits' | 'countsDown'): void;
  /** Calls the listeners of the list. */
  announce(): void;
  log(id: string, outcome: string): void;
}

export function makeApprovalCountdown(deps: CountdownDeps) {
  /** The time of the last pass. Null until the first `tick`, so a dashboard that is not the primary one moves no deadline. */
  let lastPassMs: number | null = null;
  let isStarted = false;
  /** The people whose messages are being sent. */
  const sending = new Set<string>();

  const isAway = (nowMs: number): boolean => lastPassMs === null || nowMs - lastPassMs > AWAY_AFTER_MS;

  /** The rule for the writer of an entry. */
  function ruleOf(record: ForeignMessageRecord, people: readonly ForeignMessagePerson[] = listForeignMessagePeople()): ForeignMessagePerson | null {
    const own = people.filter(({ door, writerId }) => door === record.door && writerId === record.writerId);
    if (own.length === 0) return null;
    const account = deps.account(record);
    return own.find((person) => person.account === account) ?? null;
  }

  /** Starts and stops countdowns, and tells the writers. True when it changed an entry. It never calls the listeners. */
  function pass(): boolean {
    if (!isStarted) return false;
    const nowMs = deps.now();
    const wasAway = isAway(nowMs);
    lastPassMs = nowMs;
    if (!hasCountdownWork()) return false;

    const people = listForeignMessagePeople();
    const paused = isAutomaticPaused();
    const waiting = listLiveForeignMessages().filter(({ status }) => status === 'waiting');
    /** The entries that do not count now. */
    const idle: { readonly record: ForeignMessageRecord; readonly rule: ForeignMessagePerson | null }[] = [];
    /** By person: when their last countdown ends. */
    const lastEnd = new Map<string, number>();
    let any = false;

    for (const record of waiting) {
      const { autoAtMs } = record;
      const rule = record.kind === 'message' && !paused && record.autoOff === null && record.target.projects.length === 0 ? ruleOf(record, people) : null;
      const isReady = rule !== null && deps.filesReady(record);
      if (autoAtMs === null) {
        idle.push({ record, rule: isReady ? rule : null });
        continue;
      }
      const isOver = autoAtMs <= nowMs;
      // The clock was set back.
      const isTooFar = autoAtMs - nowMs > ((record.autoSeconds ?? 0) + 1) * 1_000;
      // Files are not known for a moment after a restart. The card showed them, so the countdown goes on, but not to its end.
      const mayGoOn = rule !== null && (isReady || !isOver);
      if (mayGoOn && !isTooFar && !(wasAway && isOver)) {
        lastEnd.set(rule.id, Math.max(lastEnd.get(rule.id) ?? 0, autoAtMs));
      } else if (clearForeignCountdown(record.id, autoAtMs)) {
        any = true;
        idle.push({ record, rule: isReady ? rule : null });
      }
    }

    /** By person: the end of the countdown before, of those that start in this pass. */
    const before = new Map<string, number>();
    for (const { record, rule } of idle) {
      if (rule !== null) {
        const fullMs = rule.seconds * 1_000;
        const atMs = Math.max((before.get(rule.id) ?? nowMs) + fullMs, lastEnd.get(rule.id) ?? 0);
        const seconds = Math.ceil((atMs - nowMs) / 1_000);
        if (!startForeignCountdown(record.id, record.revision, { atMs, seconds })) continue;
        before.set(rule.id, atMs);
        any = true;
        deps.log(record.id, 'countdown_started');
        deps.tell(record, COUNTDOWN_TEXT.goesOn(record.context.ownerName ?? 'the owner', countdownWords(seconds)), 'countsDown');
      } else if (takeBackForeignCountdownText(record.id)) {
        any = true;
        deps.log(record.id, 'countdown_stopped');
        deps.tell(record, COUNTDOWN_TEXT.waitsNow(record.context.ownerName ?? 'the owner'), 'waits');
      }
    }
    return any;
  }

  /** Sends what is over for one person, one after the other. */
  async function sendFor(personId: string, due: readonly ForeignMessageRecord[]): Promise<void> {
    sending.add(personId);
    try {
      for (const { id, autoAtMs } of due) {
        // It slept during the delivery before this one: the next pass decides first.
        if (isAway(deps.now())) return;
        const record = getForeignMessage(id);
        if (record === null || autoAtMs === null || record.autoAtMs !== autoAtMs) continue;
        const refused = await deps.deliver(record, autoAtMs).catch((error: unknown) => `Not sent: ${error instanceof Error ? error.message : String(error)}`);
        // Refused before the claim, so it still counts. Else it would be tried again every second.
        if (refused !== null && failForeignCountdown(id, autoAtMs, refused)) {
          deps.log(id, 'not_sent');
          pass();
          deps.announce();
        }
      }
    } finally {
      sending.delete(personId);
    }
  }

  /** Called every second by the primary dashboard. Two calls may run at the same time. */
  async function tick(): Promise<void> {
    isStarted = true;
    if (pass()) deps.announce();
    if (!hasCountdownWork()) return;
    const nowMs = deps.now();
    const people = listForeignMessagePeople();
    const due = new Map<string, ForeignMessageRecord[]>();
    for (const record of listLiveForeignMessages()) {
      if (record.status !== 'waiting' || record.autoAtMs === null || record.autoAtMs > nowMs) continue;
      const rule = ruleOf(record, people);
      if (rule !== null && !sending.has(rule.id)) due.set(rule.id, [...(due.get(rule.id) ?? []), record]);
    }
    await Promise.all([...due].map(([personId, records]) =>
      sendFor(personId, records.sort((one, other) => one.autoAtMs! - other.autoAtMs! || one.arrivedAtMs - other.arrivedAtMs))));
  }

  return { ruleOf, pass, tick };
}
