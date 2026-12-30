/**
 * ProjectNode — the issue rows of one project in the left column's Issues pane
 * (PAN-7480 WI-4): the open ones, then one line for those that are merged with
 * nothing left for a person to do, then what the caller puts after them. The
 * groups and the filters come from `lib/issueListFacts`, like the tab's count
 * and dot. The selected issue's row is always listed, whatever the filter.
 */
import type { ReactNode } from 'react';
import { useIssueBuilders } from '../../../lib/issueBuilders';
import { useIssueListFacts, type IssueListFacts } from '../../../lib/issueListFacts';
import { issueStateWords } from '../../../lib/issueStateWords';
import { compareIssueTimes, issueMoments } from '../../../lib/issueTimes';
import { useLeftLists, type IssueListOrder, type ProjectLists } from '../../../lib/leftLists';
import { derivedForIssue } from '../../../lib/pipeline-state';
import { issueByIdentifier } from '../../../lib/selectors/issueIndex';
import { useDashboardStore } from '../../../lib/store';
import { listRowStanding } from '../pipeline-helpers';
import { SCAN_WORDS, type ProjectScanGap } from '../projectScan';
import { NextTry } from '../NextTry';
import { NoTickets } from '../../tickets-being-read/TicketsBeingRead';
import { FeatureItem, sessionMatchesFilter, type TreeSessionFilter } from './FeatureItem';
import { FoldedLine } from './FoldedLine';
import type { Harness } from '../../shared/ModelPicker';
import columnStyles from './issueRow.module.css';
import styles from '../styles/command-deck.module.css';

import type { ProjectFeature } from './feature-types';

export type {
  ResourceSource,
  ProjectFeatureResourceDetails,
  ProjectFeatureResourceIdentifiers,
  ProjectFeature,
} from './feature-types';

interface ProjectNodeProps {
  name: string;
  /** For "No open issues", which is not true while its tickets are read. */
  projectKey?: string;
  features: ProjectFeature[];
  selectedFeature: string | null;
  onSelectFeature: (issueId: string) => void;
  /** "Full page" in an unfolded row (PAN-8027). */
  onOpenIssueTab: (issueId: string) => void;
  selectedSessionId?: string | null;
  onSelectSession?: (issueId: string, sessionId: string) => void;
  issueTitles?: Record<string, string>;
  issueCosts?: Record<string, number>;
  /** Which issues show: all of them, or those that need a person or work. */
  show?: ProjectLists['issues']['filter'];
  /** The order of the open rows and of the merged ones. */
  sort?: IssueListOrder;
  /** Which agents count: an issue without one of them is hidden. */
  filter?: TreeSessionFilter;
  onStopSession?: (sessionId: string) => void;
  onViewTerminal?: (sessionId: string) => void;
  onPauseSession?: (sessionId: string) => void;
  onResumeSession?: (sessionId: string) => void;
  onUnpauseSession?: (sessionId: string) => void;
  onRestartSession?: (sessionId: string, issueId: string, sessionType?: string, role?: string, model?: string, harness?: Harness) => void;
  onDeepWipe?: (issueId: string) => void;
  onOpenStateDir?: (sessionId: string) => void;
  onViewJsonl?: (sessionId: string) => void;
  onCleanupOrphanedResources?: (issueId: string) => void;
  onOpenPlanDialog?: (issueId: string) => void;
  /** PAN-7562: the agents are not read yet, so no row says that nobody works on it. */
  agentsPending?: boolean;
  containerStats?: Record<string, { id: string; name: string; cpuPercent: number; memoryUsage: number; status: 'running' | 'stopped' | 'unhealthy' | 'restarting' }>;
  /** PAN-7251: `features` may miss issues, so an empty list is not "none". */
  scan?: ProjectScanGap;
  /** With `scan`: when the rows from before the server's start were read. */
  keptAt?: string;
  /** With `scan`: when the server asks GitHub again. */
  nextTryAt?: string;
  /** What follows the merged ones: the Workspaces group. Hidden, like them, by "Needs you" and "Working". */
  children?: ReactNode;
}

interface Row { feature: ProjectFeature; facts: IssueListFacts }

/** The issue IDs in the chosen order, as one string, so that the list renders only when a row moves. */
function useIssueOrder(features: readonly ProjectFeature[], sort: IssueListOrder, agentsPending: boolean): string[] {
  const { builders, loaded } = useIssueBuilders();
  const ids = useDashboardStore((state) => (sort === 'default' ? '' : features
    .map((feature) => {
      const derived = derivedForIssue(state.derivedIssueStateByIssueId, { identifier: feature.issueId });
      const issue = issueByIdentifier(state.issuesRaw, feature.issueId);
      // The words of the row, for the time it shows (PAN-7647).
      const since = sort === 'state' ? issueStateWords({
        derived, issue, standing: listRowStanding(feature, derived, issue, builders[feature.issueId.toUpperCase()], agentsPending || !loaded), now: Date.now(),
      }).since : undefined;
      return issueMoments(feature.issueId, derived, issue ?? feature, since);
    })
    .sort((a, b) => compareIssueTimes(sort, a, b))
    .map((moments) => moments.issueId)
    .join('\n')));
  return ids.split('\n');
}

const NONE_FOUND = { 'needs-you': 'No issue needs you', working: 'No agent works on an issue' } as const;

export function ProjectNode({
  name, projectKey, features, selectedFeature, onSelectFeature, onOpenIssueTab, issueTitles, issueCosts, show = 'open', sort = 'default', filter = 'all', scan, keptAt, nextTryAt, children, ...row
}: ProjectNodeProps) {
  const facts = useIssueListFacts(features);
  const mergedOpen = useLeftLists((state) => state.mergedOpen);
  const isSelected = ({ feature }: Row) => feature.issueId === selectedFeature;
  const order = useIssueOrder(features, sort, row.agentsPending === true);
  const rows: Row[] = features.map((feature, index) => ({ feature, facts: facts[index]! }));
  if (sort !== 'default') rows.sort((a, b) => order.indexOf(a.feature.issueId) - order.indexOf(b.feature.issueId));
  const byAgent = rows.filter((entry) => filter === 'all' || (entry.feature.sessions ?? []).some((session) => sessionMatchesFilter(session, filter)));

  const matches = ({ facts: fact }: Row) => (show === 'needs-you' ? fact.needsYou : show === 'working' ? fact.working : fact.group === 'open');
  const matching = byAgent.filter(matches);
  const merged = show === 'open' ? byAgent.filter((entry) => entry.facts.group === 'merged') : [];
  // The selected row stays in its place: among the merged ones when their line is there, else among these.
  const listed = rows.filter((entry) => matching.includes(entry) || (isSelected(entry) && !merged.includes(entry)));
  const mergedListed = mergedOpen ? merged : merged.filter(isSelected);

  const none = show !== 'open'
    ? NONE_FOUND[show]
    : filter !== 'all'
      ? `No open issue has ${filter === 'alive' ? 'an agent that is alive' : 'a failed agent'}`
      : 'No open issues';

  const item = ({ feature }: Row) => (
    <FeatureItem
      key={feature.issueId}
      {...row}
      feature={feature}
      isSelected={selectedFeature === feature.issueId}
      onSelect={() => onSelectFeature(feature.issueId)}
      onOpenFullPage={() => onOpenIssueTab(feature.issueId)}
      title={issueTitles?.[feature.issueId.toLowerCase()] || issueTitles?.[feature.issueId] || feature.title}
      cost={issueCosts?.[feature.issueId.toLowerCase()] || issueCosts?.[feature.issueId]}
      filter={filter}
    />
  );

  return (
    <div className={styles.projectNode} data-component="project-node" data-project-name={name}>
      {matching.length === 0 && (
        <p className={columnStyles.empty} data-testid="issues-empty">
          {features.length === 0 && scan && !keptAt ? (nextTryAt ? <NextTry at={nextTryAt} sentence /> : SCAN_WORDS[scan].line) : <NoTickets projectKey={projectKey}>{none}</NoTickets>}
        </p>
      )}
      {listed.map(item)}
      {merged.length > 0 && (
        <FoldedLine
          testId="issues-merged"
          label="Merged, nothing to do"
          count={merged.length}
          open={mergedOpen}
          onToggle={() => useLeftLists.setState({ mergedOpen: !mergedOpen })}
        />
      )}
      {mergedListed.map(item)}
      {show === 'open' && children}
    </div>
  );
}
