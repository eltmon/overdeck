import { ViewToggle } from '../shared/ViewToggle';
import { ActivityTab } from '../CommandDeck/ZoneCOverviewTabs/ActivityTab';
import { DiscussionsTab } from '../CommandDeck/ZoneCOverviewTabs/DiscussionsTab';
import HappenedFeed from '../Stage/cockpit/HappenedFeed';
import { ChangedFilesView } from '../Stage/cockpit/ChangedFilesView';
import { DeftScopeView } from '../deft/DeftScopeView';
import { DeftScopeDag } from '../deft/DeftScopeDag';
import { TasksPanel } from '../TasksPanel';
import { PrdBody } from '../PrdViewer';
import { DrawerPlanPanel, DrawerActivityPanel } from '../drawer/DrawerSecondaryPanels';
import DrawerArtifactsPanel from '../drawer/DrawerArtifactsPanel';
import { IssueChecksPanel } from '../issue-view/IssueChecksPanel';
import { AcceptancePanel } from '../factory-results';
import { ReviewActivityTracker } from '../factory-metrics';
import { ISSUE_TAB_VIEWS, type IssueTabValue } from './issueTabs';
import { IssueMergeFacts } from './IssueMergeFacts';
import { MemberChanges, useIsSpanningIssue } from './MemberChanges';

function ViewSwitch({ entry, value, label, onSelect }: { entry: 'plan' | 'changes' | 'activity'; value: IssueTabValue; label: string; onSelect: (value: IssueTabValue) => void }) {
  return (
    <div className="mb-[14px]">
      <ViewToggle ariaLabel={label} value={value} onChange={onSelect} options={(ISSUE_TAB_VIEWS[entry] ?? []).map((view) => ({ id: view.value, label: view.label }))} />
    </div>
  );
}

interface ViewBodyProps { issueId: string; value: IssueTabValue; onSelect: (value: IssueTabValue) => void }

export function IssueTasksBody({ issueId }: { issueId: string }) {
  return (
    <>
      <DeftScopeView issueId={issueId} />
      <div data-testid="drawer-tab-panel-tasks" data-section="DrawerTasksList"><TasksPanel issueId={issueId} /></div>
    </>
  );
}

export function IssuePlanBody({ issueId, value, onSelect }: ViewBodyProps) {
  const onMap = value !== 'prd';
  // On the map, every element down to the viewer passes the tab's height on.
  return (
    <div data-testid="issue-tab-plan" className={onMap ? 'flex flex-1 flex-col' : undefined}>
      <ViewSwitch entry="plan" value={value} label="Plan views" onSelect={onSelect} />
      {!onMap ? (
        <div data-testid="issue-plan-prd"><PrdBody issueId={issueId} /></div>
      ) : (
        <div data-testid="issue-plan-map" className="flex flex-1 flex-col">
          <DeftScopeDag issueId={issueId} />
          <div data-section="PlanMapCard" className="contents">
            <div data-section="DrawerPlanPanel / XBriefViewer" className="flex flex-1 flex-col"><DrawerPlanPanel issueId={issueId} /></div>
          </div>
        </div>
      )}
    </div>
  );
}

/** PAN-6944: an issue that spans registered projects shows one column per member; any other issue shows its changed files. */
function IssueFilesBody({ issueId }: { issueId: string }) {
  const spanning = useIsSpanningIssue(issueId);
  return spanning
    ? <div data-testid="issue-changes-members" data-section="MemberChanges"><MemberChanges issueId={issueId} /></div>
    : <div data-testid="drawer-tab-panel-files" data-section="ChangedFilesView"><ChangedFilesView issueId={issueId} /></div>;
}

export function IssueChangesBody({ issueId, value, onSelect }: ViewBodyProps) {
  return (
    <div data-testid="issue-tab-changes">
      <ReviewActivityTracker issueId={issueId} />
      <IssueMergeFacts issueId={issueId} />
      <ViewSwitch entry="changes" value={value} label="Change views" onSelect={onSelect} />
      {value === 'checks' ? <IssueChecksPanel issueId={issueId} />
        : value === 'artifacts' ? (
          <div data-section="Cost / Artifacts / Ship homes" className="contents">
            <div data-testid="issue-changes-artifacts" data-section="DrawerArtifactsPanel"><DrawerArtifactsPanel issueId={issueId} /></div>
          </div>
        )
        : value === 'acceptance' ? <div data-testid="issue-changes-acceptance"><AcceptancePanel issueId={issueId} variant="full" /></div>
        : <IssueFilesBody issueId={issueId} />}
    </div>
  );
}

export function IssueActivityBody({ issueId, value, onSelect }: ViewBodyProps) {
  return (
    <div data-testid="issue-tab-activity">
      <ViewSwitch entry="activity" value={value} label="Activity views" onSelect={onSelect} />
      {value === 'history' ? (
        <div data-testid="issue-activity-history"><ActivityTab issueId={issueId} /></div>
      ) : (
        <div data-testid="issue-activity-feed" className="space-y-[18px]">
          <HappenedFeed issueId={issueId} />
          <div data-section="DrawerActivityRail / DrawerActivityPanel"><DrawerActivityPanel issueId={issueId} /></div>
        </div>
      )}
    </div>
  );
}

export function IssueDiscussionBody({ issueId }: { issueId: string }) {
  return <div data-testid="issue-tab-discussion"><DiscussionsTab issueId={issueId} /></div>;
}
