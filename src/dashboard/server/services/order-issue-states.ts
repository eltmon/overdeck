/**
 * PAN-7627: what the server knows about issues without asking a tracker or a forge, for the order
 * routes: the derived pipeline states, and whether a missing issue row means that the issue is closed.
 */
import type { DerivedIssueState } from '@overdeck/contracts';

import { extractPrefix } from '../../../lib/issue-id.js';
import { resolveTrackerType } from '../../../lib/tracker-utils.js';
import { getSharedIssueService, isSharedIssueServiceStarted } from './issue-service-singleton.js';

export type OrderIssueStates = ReadonlyMap<string, DerivedIssueState>;

/** Every derived state computed so far; empty before the issue service has started. */
export function liveOrderIssueStates(): OrderIssueStates {
  if (!isSharedIssueServiceStarted()) return new Map();
  return new Map(getSharedIssueService().listDerivedStates().map((derived) => [derived.issueId.toUpperCase(), derived]));
}

/**
 * The poll holds every open GitHub issue, so a GitHub issue without a row is closed. The other
 * trackers are polled in part. The tracker follows from the ID's prefix, so each prefix resolves
 * once: a backlog holds hundreds of issues, and resolving one reads a settings file.
 */
export function createFullyPolled(): (issueId: string) => boolean {
  const byPrefix = new Map<string, boolean>();
  return (issueId) => {
    const prefix = extractPrefix(issueId) ?? issueId;
    const known = byPrefix.get(prefix);
    if (known !== undefined) return known;
    const polled = resolveTrackerType(issueId) === 'github';
    byPrefix.set(prefix, polled);
    return polled;
  };
}
