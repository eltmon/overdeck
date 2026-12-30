/**
 * Who works on an issue, for the issue page (PAN-7562). It decides from the same
 * project list, session trees and conversations as the lanes of Home, so both say
 * the same. An issue that is not in the project list has only its builder.
 */
import type { DerivedIssueState } from '@overdeck/contracts';
import { useIssueBuilder, type IssueBuilder } from '../../lib/issueBuilders';
import { useDashboardStore, useDerivedIssueState } from '../../lib/store';
import { useDeckProjects } from '../frame/deck/useDeckProjects';
import type { IssueStanding } from './issueStanding';
import { bucketFeaturePhase, issueStanding } from './pipeline-helpers';
import type { ProjectFeature } from './ProjectTree/feature-types';

export interface StandingFacts {
  issueId: string;
  derived: DerivedIssueState | undefined;
  /** The issue in the project list, with its sessions. */
  listed: ProjectFeature | undefined;
  builder: IssueBuilder | undefined;
  /** False while the agents, the conversations or the states are not read yet. */
  loaded: boolean;
}

/** The one rule for the standing of an issue, for a page (`useIssueStanding`) and for a list (`useStandingOf`). */
export function standingFor({ issueId, derived, listed, builder, loaded }: StandingFacts): IssueStanding | null {
  const feature = listed ?? ({ issueId } as ProjectFeature);
  const standing = issueStanding({ feature, derived, phase: bucketFeaturePhase(feature, derived), builder }, { agentsPending: !loaded });
  return !listed && standing?.kind === 'stalled' ? null : standing;
}

export function useIssueStanding(issueId: string): IssueStanding | null {
  const derived = useDerivedIssueState(issueId);
  // Before the first snapshot an issue in review has no state either, and would flash as Building (PAN-7582).
  const statePending = useDashboardStore((s) => !s.bootstrapComplete) && derived === undefined;
  const { projectsWithSessions, sessionTreesLoaded } = useDeckProjects({ poll: false });
  const { builder, loaded } = useIssueBuilder(issueId);
  const id = issueId.toLowerCase();
  const listed = projectsWithSessions.flatMap((project) => project.features).find((entry) => entry.issueId.toLowerCase() === id);
  return standingFor({ issueId, derived, listed, builder, loaded: sessionTreesLoaded && loaded && !statePending });
}
