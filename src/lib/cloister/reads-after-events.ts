/**
 * PAN-7509: one read for several events, and never one that is older than the event it answers.
 *
 * Events and reads get numbers in the order they happen. An event may use the last read of its key when that one is about
 * the same thing and began after the event came in. Numbers, not times: a read can begin in the millisecond of an event.
 */
export class ReadsAfterEvents<T> {
  #count = 0;
  readonly #last = new Map<string, { of: string; began: number; answer: Promise<T> }>();
  readonly #isRead: (answer: T) => boolean;

  /** `isRead` is false for an answer that only says that the read failed. The readers of the relay do not throw then. */
  constructor(isRead: (answer: T) => boolean) {
    this.#isRead = isRead;
  }

  /** Call it when the event comes in, before anything is awaited. */
  event(): number {
    return ++this.#count;
  }

  read(key: string, of: string, event: number, read: () => Promise<T>): Promise<T> {
    const last = this.#last.get(key);
    if (last?.of === of && last.began > event) return last.answer;
    const entry = { of, began: ++this.#count, answer: read() };
    this.#last.set(key, entry);
    // A failed read answers nobody else.
    const drop = () => { if (this.#last.get(key) === entry) this.#last.delete(key); };
    entry.answer.then((answer) => { if (!this.#isRead(answer)) drop(); }, drop);
    return entry.answer;
  }

  forget(key: string): void {
    this.#last.delete(key);
  }

  clear(): void {
    this.#last.clear();
  }
}
