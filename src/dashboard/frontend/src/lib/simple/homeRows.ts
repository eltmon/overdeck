/**
 * PAN-8034 — the rows of Home: of all projects, or of the one that the person
 * chose. Pure, so the sections, the counts of the status line and "is there
 * anything at all" come from one place.
 */
import type { AgentSnapshot } from '@overdeck/contracts';
import { splitNeedsYouByProject, type NeedsYouItem } from '../selectors/needsYou';
import type { SimpleIssueDerivation } from './derive';
import { justFiled } from './justFiled';
import type { SimpleNeedsYouCard, SimpleSecondarySections } from './needsYouCards';
import type { HomeDerivations } from './useHomeDerivations';

export interface HomePausedRow {
  agent: AgentSnapshot;
  derivation: SimpleIssueDerivation | undefined;
}

export interface HomeRows {
  /** The items of "Needs you"; `cards` has one row for each. */
  needsItems: readonly NeedsYouItem[];
  cards: SimpleNeedsYouCard[];
  ready: SimpleIssueDerivation[];
  readyToStart: SimpleIssueDerivation[];
  filed: SimpleIssueDerivation[];
  working: SimpleIssueDerivation[];
  trouble: SimpleSecondarySections['trouble'];
  paused: HomePausedRow[];
  finished: SimpleIssueDerivation[];
  /** How many answers wait outside the chosen project; 0 without one. */
  outside: number;
  /** No section has a row. */
  empty: boolean;
}

/**
 * `home` has already left out what a "Needs you" item of any project covers, so a filter by project
 * never brings such an issue back. An issue with an active pause shows only as paused (PAN-6033 D-6).
 */
export function homeRows(
  home: HomeDerivations,
  pauses: readonly AgentSnapshot[],
  only?: { projectKey: string; projectOf: (issueId: string) => string | undefined },
): HomeRows {
  const mine = (issueId: string | undefined) => !only || (issueId !== undefined && only.projectOf(issueId) === only.projectKey);
  const own = (rows: readonly SimpleIssueDerivation[]) => rows.filter((d) => mine(d.issue.identifier));

  const needs = only ? splitNeedsYouByProject(home.needsItems, only.projectKey) : { here: home.needsItems, outside: 0 };
  const here = new Set(needs.here);
  const pausedIds = new Set(pauses.map((agent) => agent.issueId?.toUpperCase()));
  const notPaused = (d: SimpleIssueDerivation) => !pausedIds.has(d.issue.identifier.toUpperCase());

  const lists = {
    cards: home.cards.filter((card) => here.has(card.item)),
    ready: own(home.buckets.ready),
    readyToStart: own(home.secondary.readyToStart),
    // `justFiled` keeps five, so it gets the issues of the project alone.
    filed: only ? justFiled(own(home.derivations)) : home.filed,
    working: own(home.working).filter(notPaused),
    trouble: home.secondary.trouble.filter(({ derivation }) => mine(derivation.issue.identifier) && notPaused(derivation)),
    paused: pauses
      .filter((agent) => mine(agent.issueId))
      .map((agent) => ({ agent, derivation: agent.issueId ? home.byIdentifier.get(agent.issueId.toLowerCase()) : undefined })),
    finished: own(home.buckets.finished),
  };
  return {
    ...lists,
    needsItems: needs.here,
    outside: needs.outside,
    empty: Object.values(lists).every((rows) => rows.length === 0),
  };
}
