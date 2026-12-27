/**
 * Which backlog issues an order book may suggest (PAN-7627): open issues that nobody works on.
 *
 * Decides from local state only, so reading the suggestions asks no tracker. Pure: imports only
 * `@overdeck/contracts` types and sibling `orders/` modules, so `lint:circular` stays clean.
 */
import type { DerivedIssueState } from '@overdeck/contracts';

import type { OrderIssueState } from './types.js';

export interface OpenCandidateFacts {
  /** The local issue rows by upper-case ID, as `OrderIssueLookup` returns them. */
  rows: ReadonlyMap<string, OrderIssueState>;
  /** The derived pipeline states by upper-case ID. */
  states: ReadonlyMap<string, DerivedIssueState>;
  /**
   * True when the poll holds every open issue of this issue's tracker, so a missing row means
   * closed. Linear, Jira and Rally are polled in part: a missing row there says nothing.
   */
  fullyPolled: (issue: string) => boolean;
}

function canStart(issue: string, { rows, states, fullyPolled }: OpenCandidateFacts): boolean {
  const row = rows.get(issue);
  if (row ? !row.open || row.parked || row.mergedLabel : fullyPolled(issue)) return false;
  const derived = states.get(issue);
  if (!derived) return true;
  // A planning agent or an open pull request holds an issue that still reads `backlog` or `planned`.
  return (derived.state === 'planned' || derived.state === 'backlog') && !derived.agentLive && !derived.pr;
}

/** The nodes that can start, in the given order, each with its place (1, 2, 3, …) among them. */
export function openCandidates<T extends { issue: string }>(
  nodes: readonly T[],
  facts: OpenCandidateFacts,
): Array<T & { position: number }> {
  return nodes
    .filter((node) => canStart(node.issue.toUpperCase(), facts))
    .map((node, index) => ({ ...node, position: index + 1 }));
}
