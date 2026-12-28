/**
 * PAN-7499: the first start on a home that knows nothing. It has 20 places for looks at GitHub and wants more, so what a new
 * user does not see yet waits until the first pipeline lists are there: the patrol that closes issues out, and whether events
 * arrive. It waits for the start at most.
 *
 * Nothing is known when no pipeline lists were ever kept in this home. An answer that ran out or changed leaves the file
 * there, so a home that is in use is never a new one. Whoever a person or a promised merge waits for does not ask here.
 *
 * Only in the server and its Deacon, the processes with a budget for GitHub. They share the file, not the lists.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { getOverdeckHome } from '../paths.js';
import { gitHubBudgetDoor } from './budget.js';

/** As long as a start. */
export const FIRST_LISTS_WAIT_MS = 5 * 60_000;

let isOver = false;
let firstAskedAt: number | null = null;

/** Whether this is such a start and its first lists are not there yet. */
export function waitsForFirstLists(now: number = Date.now()): boolean {
  if (isOver || gitHubBudgetDoor() === null) return false;
  firstAskedAt ??= now;
  isOver = now - firstAskedAt >= FIRST_LISTS_WAIT_MS || existsSync(join(getOverdeckHome(), 'github-quota', 'kept-membership.json'));
  return !isOver;
}

export function resetFirstStartForTests(): void {
  isOver = false;
  firstAskedAt = null;
}
