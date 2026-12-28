/**
 * PAN-7760: code writes to disk behind the call that caused it, for example the ledger of the GitHub requests. A test that
 * then removed its temporary home met the write on a loaded machine and was red by chance (ENOTEMPTY). So after each test,
 * also a failed one, and before its `afterEach`, the runner waits until the writes under way have ended.
 *
 * `no-real-home-writes.ts` knows them, because every write of the code under test passes there. What `afterEach` or
 * `afterAll` themselves start is not waited for: the test waits for that, or the guard there makes it red.
 */
import { TestRunner } from 'vitest';

import { RUNNING_WRITES } from './running-writes.js';

/** Then the test goes on: a write that never ends is its own problem. */
const LONGEST_MS = 2_000;
// A test may fake them.
const [later, soon, now] = [setTimeout, setImmediate, performance.now.bind(performance)];

export async function writesHaveEnded(longestMs = LONGEST_MS): Promise<void> {
  const running = (globalThis as Record<symbol, unknown>)[RUNNING_WRITES] as ReadonlyMap<Promise<unknown>, string> | undefined;
  const end = now() + longestMs;
  // A chain starts its next write when the last one has ended.
  for (await new Promise((go) => { soon(go); }); running && running.size > 0 && now() < end; await new Promise((go) => { soon(go); })) {
    await Promise.race([Promise.allSettled([...running.keys()]), new Promise((go) => { later(go, end - now()).unref(); })]);
  }
}

export default class extends TestRunner {
  onTaskFinished(): Promise<void> {
    return writesHaveEnded();
  }
}
