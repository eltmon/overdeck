/**
 * PAN-8523: may an automatic path start or resume something for this issue now?
 *
 * The order is closed, then the start hold, then unknown. A closed ticket must
 * not be listed for the operator as a held start (PAN-7396), and a held one
 * whose tracker is silent must be listed. So the tracker is asked first and its
 * silence is reported last.
 */
import type { HeldStartItem } from '@overdeck/contracts';

import { heldAtStart } from '../network/start-hold.js';
import { askIssueState } from './issue-closed.js';

/** `unknown`: the tracker gave no answer; ask again at the next pass. */
export type AutomaticStart = 'go' | 'closed' | 'held' | 'unknown';

/** Ask right before acting, after the local gates. `begunAt` as in `heldAtStart`. */
export async function automaticStart(issueId: string, item: HeldStartItem, begunAt: number | null): Promise<AutomaticStart> {
  const state = await askIssueState(issueId);
  if (state === 'closed') return 'closed';
  if (heldAtStart(item, begunAt)) return 'held';
  return state === 'unknown' ? 'unknown' : 'go';
}
