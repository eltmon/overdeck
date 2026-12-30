import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  IssueActivityBody,
  IssueChangesBody,
  IssuePlanBody,
  IssueTasksBody,
} from './IssueDetailTabBodies';

vi.mock('../drawer/DrawerSecondaryPanels', () => ({
  DrawerPlanPanel: () => <div data-testid="mock-drawer-plan-panel" />,
  DrawerActivityPanel: (props: { issueId?: string | null }) => (
    <div data-testid="mock-drawer-activity-panel">{props.issueId}</div>
  ),
}));
vi.mock('../PrdViewer', () => ({ PrdBody: () => <div data-testid="mock-prd-body" /> }));
vi.mock('../Stage/cockpit/ChangedFilesView', () => ({ ChangedFilesView: () => <div data-testid="mock-changed-files-view" /> }));
vi.mock('../issue-view/IssueChecksPanel', () => ({ IssueChecksPanel: () => <div data-testid="mock-issue-checks-panel" /> }));
vi.mock('../drawer/DrawerArtifactsPanel', () => ({ default: () => <div data-testid="mock-drawer-artifacts-panel" /> }));
vi.mock('../factory-results', () => ({
  AcceptancePanel: (props: { issueId: string; variant: string }) => (
    <div data-testid="mock-acceptance-panel">{`${props.issueId}:${props.variant}`}</div>
  ),
}));
vi.mock('../factory-metrics', () => ({
  ReviewActivityTracker: (props: { issueId: string }) => <div data-testid="mock-review-activity-tracker">{props.issueId}</div>,
}));
vi.mock('../Stage/cockpit/HappenedFeed', () => ({ default: () => <div data-testid="mock-happened-feed" /> }));
vi.mock('../CommandDeck/ZoneCOverviewTabs/ActivityTab', () => ({ ActivityTab: () => <div data-testid="mock-activity-tab" /> }));
vi.mock('../CommandDeck/ZoneCOverviewTabs/DiscussionsTab', () => ({ DiscussionsTab: () => <div data-testid="mock-discussions-tab" /> }));
vi.mock('../TasksPanel', () => ({ TasksPanel: () => <div data-testid="mock-tasks-panel" /> }));
vi.mock('../deft/DeftScopeView', () => ({ DeftScopeView: () => null }));
vi.mock('../deft/DeftScopeDag', () => ({ DeftScopeDag: () => null }));
vi.mock('./IssueMergeFacts', () => ({ IssueMergeFacts: ({ issueId }: { issueId: string }) => <p data-testid="mock-merge-facts">{issueId}</p> }));
vi.mock('./MemberChanges', () => ({ MemberChanges: () => null, useIsSpanningIssue: () => false }));

describe('IssueDetailTabBodies', () => {
  it('Plan shows the map by default and the PRD on prd', () => {
    const { rerender } = render(<IssuePlanBody issueId="PAN-1" value="plan" onSelect={vi.fn()} />);
    expect(screen.getByTestId('issue-plan-map')).toBeInTheDocument();
    expect(screen.queryByTestId('issue-plan-prd')).not.toBeInTheDocument();

    rerender(<IssuePlanBody issueId="PAN-1" value="prd" onSelect={vi.fn()} />);
    expect(screen.getByTestId('issue-plan-prd')).toBeInTheDocument();
    expect(screen.queryByTestId('issue-plan-map')).not.toBeInTheDocument();
  });

  it('choosing PRD emits prd', () => {
    const onSelect = vi.fn();
    render(<IssuePlanBody issueId="PAN-1" value="plan" onSelect={onSelect} />);

    const tablist = screen.getByRole('tablist', { name: 'Plan views' });
    const prdTab = within(tablist).getByRole('tab', { name: 'PRD' });
    prdTab.click();

    expect(onSelect).toHaveBeenCalledWith('prd');
  });

  it('Changes shows Files, Checks and Artifacts by value', () => {
    const { rerender } = render(<IssueChangesBody issueId="PAN-1" value="files" onSelect={vi.fn()} />);
    expect(screen.getByTestId('drawer-tab-panel-files')).toBeInTheDocument();

    rerender(<IssueChangesBody issueId="PAN-1" value="checks" onSelect={vi.fn()} />);
    expect(screen.getByTestId('mock-issue-checks-panel')).toBeInTheDocument();

    rerender(<IssueChangesBody issueId="PAN-1" value="artifacts" onSelect={vi.fn()} />);
    expect(screen.getByTestId('issue-changes-artifacts')).toBeInTheDocument();
  });

  it('PAN-6515: Changes → Acceptance renders the full acceptance panel, listed after Artifacts', () => {
    render(<IssueChangesBody issueId="PAN-1" value="acceptance" onSelect={vi.fn()} />);
    const body = screen.getByTestId('issue-changes-acceptance');
    expect(within(body).getByTestId('mock-acceptance-panel').textContent).toBe('PAN-1:full');
    const tablist = screen.getByRole('tablist', { name: 'Change views' });
    expect(within(tablist).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Files', 'Checks', 'Artifacts', 'Acceptance']);
  });

  it('PAN-6519: Changes mounts the review activity tracker for its issue', () => {
    render(<IssueChangesBody issueId="PAN-7" value="files" onSelect={vi.fn()} />);
    expect(screen.getByTestId('mock-review-activity-tracker').textContent).toBe('PAN-7');
  });

  it.each(['files', 'checks', 'artifacts', 'acceptance'] as const)('PAN-8031: Changes has the merge facts above its view %s', (value) => {
    render(<IssueChangesBody issueId="PAN-1" value={value} onSelect={vi.fn()} />);
    const facts = screen.getByTestId('mock-merge-facts');
    expect(facts).toHaveTextContent('PAN-1');
    expect(facts.compareDocumentPosition(screen.getByRole('tablist', { name: 'Change views' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('choosing Checks emits checks', () => {
    const onSelect = vi.fn();
    render(<IssueChangesBody issueId="PAN-1" value="files" onSelect={onSelect} />);

    const tablist = screen.getByRole('tablist', { name: 'Change views' });
    within(tablist).getByRole('tab', { name: 'Checks' }).click();

    expect(onSelect).toHaveBeenCalledWith('checks');
  });

  it('Activity shows the feed above the log, and the status history on history', () => {
    const { rerender } = render(<IssueActivityBody issueId="PAN-1" value="activity" onSelect={vi.fn()} />);
    const feed = screen.getByTestId('issue-activity-feed');
    const happened = screen.getByTestId('mock-happened-feed');
    const activityPanel = screen.getByTestId('mock-drawer-activity-panel');
    expect(feed).toContainElement(happened);
    expect(feed).toContainElement(activityPanel);
    expect(happened.compareDocumentPosition(activityPanel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    rerender(<IssueActivityBody issueId="PAN-1" value="history" onSelect={vi.fn()} />);
    expect(screen.getByTestId('issue-activity-history')).toBeInTheDocument();
    expect(screen.getByTestId('mock-activity-tab')).toBeInTheDocument();
  });

  it('the Activity log receives the issue id', () => {
    render(<IssueActivityBody issueId="PAN-42" value="activity" onSelect={vi.fn()} />);
    expect(screen.getByTestId('mock-drawer-activity-panel')).toHaveTextContent('PAN-42');
  });

  it('the Map view carries the PlanMapCard marker around the plan panel', () => {
    render(<IssuePlanBody issueId="PAN-1" value="plan" onSelect={vi.fn()} />);
    const card = document.querySelector('[data-section="PlanMapCard"]');
    expect(card).toHaveClass('contents');
    expect(card?.querySelector('[data-section="DrawerPlanPanel / XBriefViewer"]')).not.toBeNull();
  });

  it('the Artifacts view carries the Cost / Artifacts / Ship homes marker', () => {
    render(<IssueChangesBody issueId="PAN-1" value="artifacts" onSelect={vi.fn()} />);
    const home = document.querySelector('[data-section="Cost / Artifacts / Ship homes"]');
    expect(home).toHaveClass('contents');
    expect(home).toContainElement(screen.getByTestId('issue-changes-artifacts'));
  });

  it('the bodies keep the console markers', () => {
    render(<IssueTasksBody issueId="PAN-1" />);
    expect(screen.getByTestId('drawer-tab-panel-tasks')).toHaveAttribute('data-section', 'DrawerTasksList');

    render(<IssuePlanBody issueId="PAN-1" value="plan" onSelect={vi.fn()} />);
    expect(document.querySelector('[data-section="DrawerPlanPanel / XBriefViewer"]')).toBeInTheDocument();

    render(<IssueChangesBody issueId="PAN-1" value="artifacts" onSelect={vi.fn()} />);
    expect(document.querySelector('[data-section="DrawerArtifactsPanel"]')).toBeInTheDocument();

    render(<IssueActivityBody issueId="PAN-1" value="activity" onSelect={vi.fn()} />);
    expect(document.querySelector('[data-section="DrawerActivityRail / DrawerActivityPanel"]')).toBeInTheDocument();
  });
});
