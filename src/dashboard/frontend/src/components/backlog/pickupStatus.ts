// PAN-6327: the one pickup status. Where an issue stands with Flywheel pickup,
// as one key, label, tone and verdict sentence. The issue header chip, the
// pickup panel, the backlog list and the forecast all call `pickupStatus`, so
// the four surfaces use the same words. Pure: no React, no fetch.
//
// The rule mirrors `isAutoPickable` (src/lib/backlog/pickup.ts): ready,
// planned and released, not parked, vetoed, objected to or an epic. The stage
// (open / picked-up / finished) comes from the derived issue state through
// `pickupStageFor` (D-14); the server's `inPipeline` field only says that a
// workspace folder exists, so it is never read here.

export type PickupStage = 'open' | 'picked-up' | 'finished';
export type PickupTone = 'rest' | 'machine' | 'human' | 'outcome' | 'bad';
export type PickupStatusKey = 'done' | 'flight' | 'vetoed' | 'parked' | 'objection' | 'notready' | 'needsplan' | 'needsrelease' | 'pickable';

export interface PickupFacts {
  ready: boolean; planned: boolean; parked: boolean; vetoed: boolean; blocksMain: boolean;
  inPipeline: boolean; released: boolean; objection: boolean;
  gate: 'auto' | 'promote' | 'vetoed';
  epic?: boolean;
}
export interface PickupContext {
  /** Default 'open'. Callers pass pickupStageFor(derived state) (D-14). `facts.inPipeline` is never read. */
  stage?: PickupStage;
  /** Sequence rank; null or undefined when not ranked. */
  rank?: number | null;
  autoPickupBacklog?: boolean;
  activeBookMember?: boolean;
}
export interface PickupStatus { key: PickupStatusKey; label: string; tone: PickupTone; verdict: string }

export const PICKUP_TONE_CLASS: Record<PickupTone, string> = {
  rest: 'badge-bg-muted badge-border-muted text-muted-foreground',
  machine: 'badge-bg-info badge-border-info text-info-foreground',
  human: 'badge-bg-warning badge-border-warning text-warning-foreground',
  outcome: 'badge-bg-success badge-border-success text-success-foreground',
  bad: 'badge-bg-destructive badge-border-destructive text-destructive-foreground',
};

/** D-10: what the header shows for a derived issue state. Moved here from PickupGateControls.tsx. */
export function pickupStageFor(state: string | null | undefined): PickupStage {
  if (state === 'merged' || state === 'closed') return 'finished';
  if (state === 'working' || state === 'in-review' || state === 'changes-requested' || state === 'ready') return 'picked-up';
  return 'open';
}

/** The pickup status of one issue. First match wins (PAN-6327 D-2). */
export function pickupStatus(facts: PickupFacts, context: PickupContext = {}): PickupStatus {
  const stage = context.stage ?? 'open';
  if (stage === 'finished') {
    return { key: 'done', label: 'Merged', tone: 'outcome', verdict: 'Merged. There is nothing left to pick up.' };
  }
  if (stage === 'picked-up') {
    return { key: 'flight', label: 'In flight', tone: 'machine', verdict: 'Picked up. An agent has it.' };
  }
  if (facts.vetoed) {
    return { key: 'vetoed', label: 'Vetoed', tone: 'bad', verdict: 'Vetoed. The Flywheel never plans or starts it.' };
  }
  if (facts.parked) {
    return { key: 'parked', label: 'Parked', tone: 'human', verdict: 'Parked. The Flywheel skips it until you unpark it.' };
  }
  if (facts.objection) {
    return { key: 'objection', label: 'Objection', tone: 'human', verdict: 'Held. The planner objected and waits for your decision.' };
  }
  if (facts.epic) {
    return { key: 'notready', label: 'Epic', tone: 'rest', verdict: 'An epic is a container. The Flywheel picks up its child issues.' };
  }
  if (!facts.ready) {
    return { key: 'notready', label: 'Not ready', tone: 'rest', verdict: 'The Flywheel will not pick this up: it is not marked ready.' };
  }
  if (!facts.planned) {
    return { key: 'needsplan', label: 'Needs plan', tone: 'rest', verdict: 'Not pickable yet: it has no plan.' };
  }
  const released = facts.released || context.autoPickupBacklog === true || context.activeBookMember === true;
  if (!released) {
    return { key: 'needsrelease', label: 'Needs release', tone: 'human', verdict: 'Not pickable yet: the plan waits for your release.' };
  }
  if (facts.gate === 'promote') {
    return { key: 'pickable', label: 'Pickable, first', tone: 'outcome', verdict: 'The Flywheel picks it up first, ahead of its rank.' };
  }
  const rank = context.rank;
  return {
    key: 'pickable',
    label: 'Pickable',
    tone: 'outcome',
    verdict: typeof rank === 'number'
      ? `The Flywheel picks it up in its turn. It is rank ${rank} in the queue.`
      : 'The Flywheel picks it up once the sequencer has ranked it.',
  };
}
