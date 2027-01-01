/**
 * PAN-8376: work with the same key runs one at a time, in the order in which it asked for its turn.
 *
 * The turns are in memory, so they hold inside one process. Every resume runs in the dashboard server.
 */

export interface Turn {
  /** Resolves when every earlier turn of the key is done. Never rejects. */
  readonly ready: Promise<void>;
  /** Gives the turn back, also before it was ready: a later turn still waits for the earlier ones. */
  done(): void;
}

export interface KeyedTurns {
  /** Takes the place in the line at once. */
  take(key: string): Turn;
  /** Runs `work` in the key's turn. Work that fails does not stop the next one. */
  run<T>(key: string, work: () => Promise<T>): Promise<T>;
}

export function createKeyedTurns(): KeyedTurns {
  /** For each key, resolves when every turn taken so far is done. */
  const tails = new Map<string, Promise<void>>();

  function take(key: string): Turn {
    const ready = tails.get(key) ?? Promise.resolve();
    let done!: () => void;
    const own = new Promise<void>((resolve) => { done = resolve; });
    const tail = ready.then(() => own);
    tails.set(key, tail);
    // Not in `done`: a turn given back before it was ready would let a later one pass the one that runs.
    void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return { ready, done };
  }

  async function run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const turn = take(key);
    await turn.ready;
    try {
      return await work();
    } finally {
      turn.done();
    }
  }

  return { take, run };
}

/** Every start of a stopped conversation, by terminal session. */
export const conversationStarts: KeyedTurns = createKeyedTurns();
