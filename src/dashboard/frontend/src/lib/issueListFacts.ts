/**
 * issueListFacts — the one source of the left Issues list's groups, filters,
 * counts and dots (PAN-7480 D-7), so that they cannot disagree. The words of an
 * agent row come from `sessionActivityWords` (PAN-7454); an issue works when one
 * of its sessions reads as live there, or when a conversation builds it (PAN-7562).
 */

import type { DerivedIssueState, SessionNode } from '@overdeck/contracts';
import { useShallow } from 'zustand/react/shallow';
import type { Issue } from '../types';
import { useBuildingIssueIds } from './issueBuilders';
import { mergedWords } from './mergedWords';
import { derivedForIssue, getPipelineIssuePhase, issueNeedsYou, shipRowStatus } from './pipeline-state';
import { issueByIdentifier } from './selectors/issueIndex';
import { sessionActivityWords, type SessionActivityTone } from './sessionActivityWords';
import { useDashboardStore, type DashboardState } from './store';

export interface IssueListFacts {
  /** `merged`: it is merged, and a person has nothing to do. */
  group: 'open' | 'merged';
  needsYou: boolean;
  working: boolean;
}

/** The part of a project's feature that the facts read. */
export interface IssueListRow {
  issueId: string;
  sessions?: readonly SessionNode[];
}

/** One object per combination, so an unchanged fact is the same object and a list renders only when one changed. */
const FACTS = new Map<string, IssueListFacts>();
function facts(group: IssueListFacts['group'], needsYou: boolean, working: boolean): IssueListFacts {
  const key = `${group}|${needsYou}|${working}`;
  let found = FACTS.get(key);
  if (!found) FACTS.set(key, found = { group, needsYou, working });
  return found;
}

export function issueListFacts(
  feature: IssueListRow,
  derived: DerivedIssueState | undefined,
  issue: Issue | undefined,
  toneOf: (session: SessionNode) => SessionActivityTone,
  nowMs: number,
  /** A conversation works on it now. */
  building = false,
): IssueListFacts {
  const sessions = feature.sessions ?? [];
  const merged = getPipelineIssuePhase(derived, issue) === 'ship' && shipRowStatus(derived, issue) !== 'ready-to-merge';
  const needsYou = issueNeedsYou(derived)
    || (merged && mergedWords(derived?.closeOut, nowMs).needsYou)
    || sessions.some((session) => session.awaitingInput === true);
  const forAPerson = needsYou || derived?.closeOut?.status === 'manual';
  return facts(merged && !forAPerson ? 'merged' : 'open', needsYou, (building && !merged) || sessions.some((session) => toneOf(session) === 'live'));
}

function factsOf(state: DashboardState, feature: IssueListRow, buildingIds: readonly string[]): IssueListFacts {
  const derived = derivedForIssue(state.derivedIssueStateByIssueId, { identifier: feature.issueId });
  const toneOf = (session: SessionNode) => sessionActivityWords(session, {
    // How an ended session ended decides between quiet and attention, never live.
    outcome: null,
    prReviewState: derived?.pr?.reviewState,
    activity: state.agentRuntimeById[session.sessionId]?.activity,
  }).tone;
  return issueListFacts(feature, derived, issueByIdentifier(state.issuesRaw, feature.issueId), toneOf, Date.now(), buildingIds.includes(feature.issueId.toUpperCase()));
}

/** The facts of `features`, in their order. */
export function useIssueListFacts(features: readonly IssueListRow[]): IssueListFacts[] {
  const buildingIds = useBuildingIssueIds();
  return useDashboardStore(useShallow((state) => features.map((feature) => factsOf(state, feature, buildingIds))));
}
