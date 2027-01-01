// PAN-6327: where an open issue stands with Flywheel pickup, as one key that
// decides the button at its top. Pure: no React, no fetch.
//
// The rule mirrors `isAutoPickable` (src/lib/backlog/pickup.ts): ready,
// planned and released, not parked, vetoed, objected to or an epic. The stage
// (open / picked-up / finished) comes from the derived issue state through
// `pickupStageFor` (D-14); the server's `inPipeline` field only says that a
// workspace folder exists, so it is never read here.

import { blockerWord, type BlockerLanding } from '../../../../../lib/orders/blocker-landing.js';

export type PickupStage = 'open' | 'picked-up' | 'finished';
export type PickupStatusKey = 'vetoed' | 'parked' | 'objection' | 'notready' | 'needsplan' | 'needsrelease' | 'pickable';

/** PAN-6395: why pickup holds a pickable issue back, as the issue-state route reports it. */
export type PickupConstraint =
  | { kind: 'blocked-by'; blockers: string[]; stalled?: Array<{ issue: string; state: 'parked' | 'vetoed' }>; landings?: Record<string, BlockerLanding> }
  | { kind: 'zone-busy'; zone: string; zoneTitle: string; holder: string };

export interface PickupFacts {
  ready: boolean; planned: boolean; parked: boolean; vetoed: boolean; blocksMain: boolean;
  inPipeline: boolean; released: boolean; objection: boolean;
  gate: 'auto' | 'promote' | 'vetoed';
  epic?: boolean;
}
/** D-10: how far an issue is, from its derived state. */
export function pickupStageFor(state: string | null | undefined): PickupStage {
  if (state === 'merged' || state === 'closed') return 'finished';
  if (state === 'working' || state === 'in-review' || state === 'changes-requested' || state === 'ready') return 'picked-up';
  return 'open';
}

export function listIssues(ids: readonly string[]): string {
  if (ids.length <= 1) return ids[0] ?? '';
  return `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`;
}

/**
 * PAN-8032: what an open issue waits for, for the top of the issue and the
 * question before a start. `wordFor` gives the word of another issue, or null;
 * `titleOf`, when given, its title.
 */
export function waitSentence(
  constraint: PickupConstraint, wordFor: (issueId: string) => string | null, titleOf: (issueId: string) => string | null = () => null,
): string {
  const named = (issueId: string, word: string | null) => {
    const title = titleOf(issueId);
    return `${issueId}${title ? `, ${title}` : ''}${word ? ` (${word})` : ''}`;
  };
  if (constraint.kind === 'zone-busy') {
    return `It waits for ${named(constraint.holder, wordFor(constraint.holder))}, which comes first in ${constraint.zoneTitle}.`;
  }
  const stalled = new Map((constraint.stalled ?? []).map((entry) => [entry.issue, entry.state === 'vetoed' ? 'ruled out' : 'parked']));
  return `It waits for ${listIssues(constraint.blockers.map((issueId) => named(issueId, stalled.get(issueId) ?? blockerWord(constraint.landings?.[issueId]) ?? wordFor(issueId))))}.`;
}

/** The pickup status of an open issue. First match wins (PAN-6327 D-2). */
export function pickupStatusKey(facts: PickupFacts, context: { autoPickupBacklog?: boolean; activeBookMember?: boolean } = {}): PickupStatusKey {
  if (facts.vetoed) return 'vetoed';
  if (facts.parked) return 'parked';
  if (facts.objection) return 'objection';
  if (facts.epic || !facts.ready) return 'notready';
  if (!facts.planned) return 'needsplan';
  return facts.released || context.autoPickupBacklog === true || context.activeBookMember === true ? 'pickable' : 'needsrelease';
}
