/**
 * The one status line of a question in a chat (PAN-8249): "waits for approval", later "waits for its operator", and at the
 * end "the answer waits". It stands only while somebody has to act, and it is deleted when the question goes on
 * (PAN-8484). What goes its normal way has no line. The approval gate shows and clears the first
 * and the last one. Nobody shows the second one any more (PAN-8481): the runner of the tied places (`chat-tie-runner.ts`)
 * only deletes one from before that.
 *
 * A question is the message that asked: `provider|installationId|eventId`. The file keeps the status of its last line,
 * what `remove` needs to find that line, and no text and no name.
 *
 * 1. `waits` is posted once for a question, and never after another line. The others are posted again when the
 *    line before them is over, as the next line of the question (`nth`).
 * 2. The record is written before the post. A restart before its `ref` is known leaves the line as it is, so
 *    nothing is posted a second time. Only a post that failed for now takes the record back.
 * 3. A line is deleted with one try, and `over` is written before it. What the service refuses stays, and nothing is
 *    posted in its place: a message can wait for 7 days, and many services delete only what is younger.
 * 4. Files from before PAN-8484 also have the words of `OldStatus`. They are read, or their lines would be posted again.
 *
 * Calls for one question run one after the other. A write drops records older than 10 days: 7 days at the gate, one
 * day of waiting and one day of work fit in.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../../../lib/paths.js';
import type { GateStatus } from './approval-gate.js';

const STATUS_LINES_FILENAME = join('integrations', 'chat-status-lines.json');
export const STATUS_LINE_KEEP_MS = 10 * 24 * 3_600_000;

export type ChatStatus = 'waits' | 'needsOperator' | 'answerWaits';
/** What a line said before PAN-8484. The first two replaced the text of a "waits" line. */
type OldStatus = 'countsDown' | 'approved' | 'stillWorking';
type KeptStatus = ChatStatus | OldStatus;
/** Each word that a record can have, and the line that it stands for. */
const LINE_OF: Readonly<Record<KeptStatus, ChatStatus | null>> = { waits: 'waits', countsDown: 'waits', approved: 'waits', needsOperator: 'needsOperator', answerWaits: 'answerWaits', stillWorking: null };

export interface ChatQuestion {
  readonly provider: string;
  readonly installationId: string;
  readonly eventId: string;
}

/** How one provider posts the line; its relay file defines it. */
export interface ChatStatusPost {
  /** `nth`: 0 for the first line of the question. Gives what `remove` needs; null when the line cannot be removed. */
  post(text: string, nth: number): Promise<string | null>;
  /** Absent: the service deletes nothing, so the line stays. */
  remove?(ref: string): Promise<void>;
  /** A later try of `post` may work. */
  mayRetry(error: unknown): boolean;
}

interface StatusRecord {
  readonly status: KeptStatus;
  /** Null: nobody can remove the line, or a restart came before its post was confirmed. */
  readonly ref: string | null;
  readonly at: number;
  /** Which line of the question it is. Absent: the first one. */
  readonly nth?: number;
  /** The question went on, and the one try to delete the line was made. */
  readonly over?: true;
}
type StatusRecords = Readonly<Record<string, StatusRecord>>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function isRecordOfLine(value: unknown): value is StatusRecord {
  if (!isObject(value)) return false;
  const { status, ref, at, nth, over } = value;
  return (
    typeof status === 'string' && Object.hasOwn(LINE_OF, status) && (ref === null || typeof ref === 'string') && typeof at === 'number' &&
    (nth === undefined || typeof nth === 'number') && (over === undefined || over === true)
  );
}

/** The parsed file without wrong entries, or null when it is not a version-1 file. */
function recordsOf(value: unknown): StatusRecords | null {
  if (!isObject(value) || value['v'] !== 1 || !isObject(value['lines'])) return null;
  return Object.fromEntries(Object.entries(value['lines']).filter((entry): entry is [string, StatusRecord] => isRecordOfLine(entry[1])));
}

const keyOf = ({ provider, installationId, eventId }: ChatQuestion): string => `${provider}|${installationId}|${eventId}`;

export class ChatStatusLines {
  private readonly path: () => string;
  private readonly now: () => number;
  private state: StatusRecords | null = null;
  /** The one queue of the file. */
  private queue: Promise<unknown> = Promise.resolve();
  /** The last call of each question that is not over. */
  private readonly turns = new Map<string, Promise<void>>();

  constructor({ path, now }: { readonly path?: () => string; now(): number }) {
    this.path = path ?? (() => join(getOverdeckHome(), STATUS_LINES_FILENAME));
    this.now = now;
  }

  /** Posts the line unless it stands already. Throws when the post failed; one that is refused is not made again. */
  show(question: ChatQuestion, status: ChatStatus, text: string, how: ChatStatusPost): Promise<void> {
    return this.inTurn(question, (key) => this.post(key, status, text, how));
  }

  /** Deletes the line that says `status`. Never posts, and never throws for a refused delete. */
  clear(question: ChatQuestion, status: ChatStatus, how: ChatStatusPost): Promise<void> {
    return this.inTurn(question, (key) => this.remove(key, status, how));
  }

  /** The status of the line that stands; null without one. */
  async shown(question: ChatQuestion): Promise<ChatStatus | null> {
    const known = await this.read(keyOf(question));
    return known === undefined || known.over ? null : LINE_OF[known.status];
  }

  private inTurn(question: ChatQuestion, step: (key: string) => Promise<void>): Promise<void> {
    const key = keyOf(question);
    const run = (this.turns.get(key) ?? Promise.resolve()).then(() => step(key));
    const settled = run.catch(() => undefined).then(() => {
      if (this.turns.get(key) === settled) this.turns.delete(key);
    });
    this.turns.set(key, settled);
    return run;
  }

  private async post(key: string, status: ChatStatus, text: string, how: ChatStatusPost): Promise<void> {
    const known = await this.read(key);
    if (known !== undefined && (status === 'waits' || (known.status === status && !known.over))) return;
    const nth = known === undefined ? 0 : (known.nth ?? 0) + 1;
    const claim: StatusRecord = { status, ref: null, at: this.now(), ...(nth === 0 ? {} : { nth }) };
    await this.write(key, claim);
    let ref: string | null;
    try {
      ref = await how.post(text, nth);
    } catch (error) {
      if (how.mayRetry(error)) await this.write(key, known ?? null);
      throw error;
    }
    if (ref !== null) await this.write(key, { ...claim, ref });
  }

  private async remove(key: string, status: ChatStatus, how: ChatStatusPost): Promise<void> {
    const known = await this.read(key);
    if (known === undefined || known.over || LINE_OF[known.status] !== status) return;
    await this.write(key, { ...known, over: true });
    if (known.ref === null || how.remove === undefined) return;
    try {
      await how.remove(known.ref);
    } catch {
      // Too old, or a person deleted it.
      console.info('[chat-status] line_not_removed');
    }
  }

  // ---- the file ----

  private read(key: string): Promise<StatusRecord | undefined> {
    return this.enqueue(async () => (await this.load())[key]);
  }

  /** Writes one record, or takes it out with null. */
  private write(key: string, record: StatusRecord | null): Promise<void> {
    return this.enqueue(async () => {
      const oldest = this.now() - STATUS_LINE_KEEP_MS;
      const kept = Object.entries(await this.load()).filter(([other, { at }]) => other !== key && at >= oldest);
      const next = Object.fromEntries(record === null ? kept : [...kept, [key, record]]);
      await this.save(next);
      this.state = next;
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<StatusRecords> {
    if (this.state) return this.state;
    const path = this.path();
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return (this.state = {});
    }
    let parsed: StatusRecords | null = null;
    try {
      parsed = recordsOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[chat-status] the status lines were unreadable; moved them to ${aside} and started empty`);
      parsed = {};
    }
    return (this.state = parsed);
  }

  private async save(lines: StatusRecords): Promise<void> {
    const path = this.path();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify({ v: 1, lines })}\n`, { mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }
}

/** The line of a message at the approval gate: it stands while the message, or its answer, waits. A countdown changes nothing in the chat. */
export async function showGateStatus(lines: Pick<ChatStatusLines, 'show' | 'clear'>, question: ChatQuestion, status: GateStatus, text: string, how: ChatStatusPost): Promise<void> {
  if (status === 'waits' || status === 'answerWaits') await lines.show(question, status, text, how);
  else if (status === 'approved') await lines.clear(question, 'waits', how);
  else if (status === 'answerOver') await lines.clear(question, 'answerWaits', how);
}

/** The one of this process. The gate and the runner share it, because the line goes from one to the other. */
export const chatStatusLines = new ChatStatusLines({ now: Date.now });
