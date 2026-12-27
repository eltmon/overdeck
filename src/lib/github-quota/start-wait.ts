/**
 * PAN-7657: what counts by hours or days is often due in a start, and then all at once. A start has enough to ask, so for
 * 10 minutes the last known answer is good enough, when it is at most a week old.
 *
 * Only in the server and its Deacon, the processes with a budget for GitHub: a command always runs for a short time.
 */
import { gitHubBudgetDoor } from './budget.js';

export const DAILY_AFTER_START_MS = 10 * 60_000;
export const KNOWN_FOR_A_START_MS = 7 * 24 * 60 * 60_000;

/** The moment by which an answer must not have run out: now, or a week ago in a start. */
export const goodSince = (now: number): number =>
  (gitHubBudgetDoor() !== null && process.uptime() * 1_000 < DAILY_AFTER_START_MS ? now - KNOWN_FOR_A_START_MS : now);
