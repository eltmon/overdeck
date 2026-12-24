import type { OrderBook, OrderBookItem, ReleasePrereq } from '@overdeck/contracts';

import type { OrderBookProgress } from './types.js';

export type OrderEligibilityConditionKey =
  | 'book-membership'
  | 'pickup-posture'
  | 'lane-slot'
  | 'prerequisites'
  | 'release-prerequisites'
  | 'prd-reverified';

export interface OrderEligibilityCondition {
  key: OrderEligibilityConditionKey;
  met: boolean;
  detail: string;
}

export interface OrderDispatchEligibility {
  eligible: boolean;
  overrideUsed: boolean;
  code?: 'off-book' | 'book-draining' | 'lane-b-busy' | 'lane-a-full' | 'prerequisite-unmet' | 'release-unmet' | 'reverify-required';
  message?: string;
  conditions: OrderEligibilityCondition[];
}

export interface EvaluateOrderDispatchInput {
  book: OrderBook;
  progress: OrderBookProgress;
  issueId: string;
  inFlightIssues: ReadonlySet<string>;
  prerequisiteTerminal?: ReadonlyMap<string, boolean>;
  /** PAN-7353: what each unmet prerequisite still waits for, keyed by upper-case id, for the refusal. */
  prerequisiteWaits?: ReadonlyMap<string, string>;
  /**
   * PAN-6944: the release-evidence read for each release triple, keyed by `releasePrereqKey`.
   * A triple with no entry is waiting. `readReleaseEvidence` results fit this type as they are.
   */
  releaseStates?: ReadonlyMap<string, OrderReleaseState>;
  offBook?: boolean;
}

/** The state of one release prerequisite, as the evidence read reported it (see release-prereqs.ts). */
export type OrderReleaseState =
  | { state: 'satisfied' }
  | { state: 'waiting'; reason?: string }
  | { state: 'refused'; reason: string }
  | { state: 'error'; reason: string };

/** The map key for one release triple: `<project>:<ISSUE>:<tag>`. */
export function releasePrereqKey(prereq: ReleasePrereq): string {
  return `${prereq.project}:${prereq.issue.toUpperCase()}:${prereq.tag}`;
}

/**
 * PAN-6944 Appendix B: true when every required release triple has a matching evidence entry
 * (same project, issue and tag). No requirements pass.
 */
export function releasesSatisfied(
  required: OrderBookItem['releasePrereqs'],
  evidence: ReadonlyArray<ReleasePrereq>,
): boolean {
  if (!required || required.length === 0) return true;
  const have = new Set(evidence.map(releasePrereqKey));
  return required.every((prereq) => have.has(releasePrereqKey(prereq)));
}

/** The first release triple that does not hold, with the operator-facing reason. */
function unmetRelease(
  required: OrderBookItem['releasePrereqs'],
  states: ReadonlyMap<string, OrderReleaseState> | undefined,
): string | undefined {
  for (const prereq of required ?? []) {
    const state = states?.get(releasePrereqKey(prereq));
    if (state?.state === 'satisfied') continue;
    if (state?.state === 'error') return `Cannot read ${prereq.project} tags: ${state.reason}`;
    if (state?.state === 'refused') return `${prereq.project} tag ${prereq.tag} is refused: ${state.reason}`;
    return `Waiting for ${prereq.project} tag ${prereq.tag}`;
  }
  return undefined;
}

export function evaluateOrderDispatchEligibility(input: EvaluateOrderDispatchInput): OrderDispatchEligibility {
  const issueId = input.issueId.toUpperCase();
  const item = input.book.items.find((candidate) => candidate.issue.toUpperCase() === issueId);
  if (!item) {
    const overrideUsed = input.offBook === true;
    return {
      eligible: overrideUsed,
      overrideUsed,
      ...(overrideUsed ? {} : {
        code: 'off-book' as const,
        message: `Issue ${issueId} is not in active order book ${input.book.id}; work-agent dispatch is blocked. Retry with --off-book only for an intentional exception.`,
      }),
      conditions: [{
        key: 'book-membership',
        met: overrideUsed,
        detail: overrideUsed
          ? `Issue ${issueId} is outside the book and the operator supplied --off-book.`
          : `Issue ${issueId} is not a member of ${input.book.id}.`,
      }],
    };
  }

  const terminalByIssue = new Map(input.progress.items.map(
    (progress) => [progress.issue.toUpperCase(), progress.terminal || progress.merged === true],
  ));
  for (const [issue, terminal] of input.prerequisiteTerminal ?? []) {
    if (!terminalByIssue.has(issue.toUpperCase())) terminalByIssue.set(issue.toUpperCase(), terminal);
  }
  const unmetPrereq = item.prereqs.find((prereq) => terminalByIssue.get(prereq.toUpperCase()) !== true);
  const prereqsMet = unmetPrereq === undefined;
  const wait = unmetPrereq ? input.prerequisiteWaits?.get(unmetPrereq.toUpperCase()) : undefined;
  const hasReleasePrereqs = (item.releasePrereqs?.length ?? 0) > 0;
  const releaseUnmet = hasReleasePrereqs ? unmetRelease(item.releasePrereqs, input.releaseStates) : undefined;
  const otherInFlight = input.book.items.filter((candidate) =>
    candidate.issue.toUpperCase() !== issueId
    && input.inFlightIssues.has(candidate.issue.toUpperCase()),
  );
  const laneBBlocker = item.lane === 'B'
    ? otherInFlight.find((candidate) => candidate.lane === 'B')
    : undefined;
  const laneAInFlight = otherInFlight.filter((candidate) => candidate.lane === 'A').length;
  const laneSlotFree = item.lane === 'B'
    ? laneBBlocker === undefined
    : laneAInFlight < input.book.settings.laneAConcurrency;

  const postureOpen = input.book.settings.posture === 'open';
  const prdReverified = !item.reVerify;
  const conditions: OrderEligibilityCondition[] = [
    { key: 'book-membership', met: true, detail: `${issueId} is a member of ${input.book.id}.` },
    {
      key: 'pickup-posture',
      met: postureOpen,
      detail: postureOpen ? 'Order-book pickup posture is OPEN.' : 'Order-book pickup posture is DRAIN.',
    },
    {
      key: 'lane-slot',
      met: laneSlotFree,
      detail: item.lane === 'B'
        ? (laneBBlocker ? `Lane B is occupied by ${laneBBlocker.issue}.` : 'Lane B has no issue in flight.')
        : `${laneAInFlight}/${input.book.settings.laneAConcurrency} Lane A slots are in flight.`,
    },
    {
      key: 'prerequisites',
      met: prereqsMet,
      detail: unmetPrereq
        ? `Prerequisite ${unmetPrereq.toUpperCase()} ${wait ?? 'is not terminal'}.`
        : 'Every prerequisite is landed or parked.',
    },
    ...(hasReleasePrereqs ? [{
      key: 'release-prerequisites' as const,
      met: releaseUnmet === undefined,
      detail: releaseUnmet ?? 'Every required release tag is verified.',
    }] : []),
    {
      key: 'prd-reverified',
      met: prdReverified,
      detail: prdReverified ? 'No PRD re-verification is pending.' : `${issueId} requires PRD re-verification before dispatch.`,
    },
  ];

  if (!postureOpen) {
    return {
      eligible: false,
      overrideUsed: false,
      code: 'book-draining',
      message: `Issue ${issueId} cannot start because order book ${input.book.id} is in DRAIN posture; no new book items may dispatch.`,
      conditions,
    };
  }
  if (unmetPrereq) {
    return {
      eligible: false,
      overrideUsed: false,
      code: 'prerequisite-unmet',
      message: `Issue ${issueId} cannot start because prerequisite ${unmetPrereq.toUpperCase()} ${wait ?? 'has not landed or been parked'}.`,
      conditions,
    };
  }
  if (releaseUnmet) {
    return {
      eligible: false,
      overrideUsed: false,
      code: 'release-unmet',
      message: `Issue ${issueId} cannot start: ${releaseUnmet}.`,
      conditions,
    };
  }
  if (!prdReverified) {
    return {
      eligible: false,
      overrideUsed: false,
      code: 'reverify-required',
      message: `Issue ${issueId} cannot start until its PRD has been re-verified against current main.`,
      conditions,
    };
  }
  if (laneBBlocker) {
    return {
      eligible: false,
      overrideUsed: false,
      code: 'lane-b-busy',
      message: `Issue ${issueId} cannot start in Lane B because ${laneBBlocker.issue} is still in flight; Lane B allows one active issue at a time.`,
      conditions,
    };
  }
  if (item.lane === 'A' && !laneSlotFree) {
    return {
      eligible: false,
      overrideUsed: false,
      code: 'lane-a-full',
      message: `Issue ${issueId} cannot start in Lane A because ${laneAInFlight} issues are already in flight and laneAConcurrency is ${input.book.settings.laneAConcurrency}.`,
      conditions,
    };
  }
  return { eligible: true, overrideUsed: false, conditions };
}
