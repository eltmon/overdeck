/**
 * The words of many issues, for a list or a pure function (PAN-8028). It reads
 * the project list, the session trees and the conversations once for all rows.
 * For one issue use `useIssueTimes(id, useIssueStanding(id))`, which renders
 * only when that issue changes.
 */
import type { IssueState } from '@overdeck/contracts';
import { useIssueBuilders } from '../../lib/issueBuilders';
import { issueStateWords, type IssueStateWords } from '../../lib/issueStateWords';
import { derivedForIssue } from '../../lib/pipeline-state';
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { useDashboardStore } from '../../lib/store';
import { useSharedTick } from '../../lib/useSharedTick';
import type { IssueStanding } from '../CommandDeck/issueStanding';
import { standingFor } from '../CommandDeck/useIssueStanding';
import { useDeckProjects } from '../frame/deck/useDeckProjects';

export type StandingOf = (issueId: string) => IssueStanding | null;
/** `listed`: what another list says of the issue, while the store has no state of it. */
export type WordsOf = (issueId: string, listed?: IssueState) => IssueStateWords;

/** Who works on each issue, for a list that renders `IssueStateLine` rows. */
export function useStandingOf(): StandingOf {
  const derivedById = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  const statesLoaded = useDashboardStore((state) => state.bootstrapComplete);
  const { projectsWithSessions, sessionTreesLoaded } = useDeckProjects({ poll: false });
  const { builders, loaded } = useIssueBuilders();
  const features = new Map(projectsWithSessions.flatMap((project) => project.features).map((feature) => [feature.issueId.toLowerCase(), feature]));
  return (issueId) => {
    const derived = derivedForIssue(derivedById, { identifier: issueId });
    return standingFor({
      issueId, derived,
      listed: features.get(issueId.toLowerCase()),
      builder: builders[issueId.toUpperCase()],
      loaded: sessionTreesLoaded && loaded && (statesLoaded || derived !== undefined),
    });
  };
}

/** True until the agents, the conversations and the states are read: the words of a list can still change (PAN-8276). */
export function useStandingsReading(): boolean {
  const statesLoaded = useDashboardStore((state) => state.bootstrapComplete);
  const { sessionTreesLoaded } = useDeckProjects({ poll: false });
  const { loaded } = useIssueBuilders();
  return !(sessionTreesLoaded && loaded && statesLoaded);
}

/** The words of each issue. */
export function useWordsOf(): WordsOf {
  const derivedById = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  const issuesRaw = useDashboardStore((state) => state.issuesRaw);
  const standingOf = useStandingOf();
  const now = useSharedTick().getTime();
  return (issueId, listed) => issueStateWords({
    derived: derivedForIssue(derivedById, { identifier: issueId }) ?? (listed && { issueId, state: listed }),
    issue: issueByIdentifier(issuesRaw, issueId),
    standing: standingOf(issueId),
    now,
  });
}
