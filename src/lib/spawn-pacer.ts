/**
 * Start few child processes per turn of the event loop (PAN-7159).
 *
 * Node starts a child process on the calling thread, and the cost grows with the size of the process
 * that starts it. The dashboard refreshes many repositories together, and a batch of 40 `git` or `glab`
 * starts in one turn stopped it for up to 245 ms. Waiting for a turn before each start lets requests
 * and timers run in between. It limits starts, not how many processes run at once.
 */

import { execFile, type ExecFileOptionsWithStringEncoding } from 'node:child_process';
import { promisify } from 'node:util';

/** Process starts allowed before the event loop gets a turn. */
export const SPAWNS_PER_TURN = 2;

// Kept from load time, so a test with fake timers does not stop the queue.
const afterThisTurn = setImmediate;

const waiting: Array<() => void> = [];
let startedThisTurn = 0;
let turnScheduled = false;

function nextTurn(): void {
  turnScheduled = false;
  startedThisTurn = 0;
  while (waiting.length > 0 && startedThisTurn < SPAWNS_PER_TURN) {
    startedThisTurn += 1;
    waiting.shift()!();
  }
  if (startedThisTurn > 0) scheduleTurn();
}

function scheduleTurn(): void {
  if (turnScheduled) return;
  turnScheduled = true;
  afterThisTurn(nextTurn);
}

/** Resolves when the caller may start one child process; start it right after the await. First come, first served. */
export function spawnTurn(): Promise<void> {
  scheduleTurn();
  if (waiting.length === 0 && startedThisTurn < SPAWNS_PER_TURN) {
    startedThisTurn += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}

/** `execFile` as a promise with text output, started in its turn. */
export async function pacedExecFile(
  file: string,
  args: readonly string[],
  options: Omit<ExecFileOptionsWithStringEncoding, 'encoding'> = {},
): Promise<{ stdout: string; stderr: string }> {
  await spawnTurn();
  return promisify(execFile)(file, args, { ...options, encoding: 'utf-8' });
}
