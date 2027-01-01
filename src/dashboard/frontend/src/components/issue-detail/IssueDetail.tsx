/**
 * PAN-2908 · C-DETAIL — the ONE issue-detail component.
 *
 * `IssueDetail` owns the issue-detail anatomy every shell shares: the
 * pipeline strip, the top band, the tab strip, the per-agent conversation
 * switcher, the tab bodies and the message box under them. Shells keep their frames (the drawer's
 * scrim/header, the Stage tab's breadcrumb) and render this as the body.
 *
 * Densities:
 * - **drawer** and **page** (PAN-5244, PAN-5253, PAN-5246) — one
 *   composition in two shells: the compact pipeline strip (phase buttons,
 *   checks chip) + top band (sentence, one button or the
 *   question card; PAN-8026) + tab strip with views + a full-width tab body. The Conversation tab uses
 *   DrawerAgentSession's conversation-header layout; Details (`overview`) is
 *   IssueDrawerDetails; Skills is IssueSkillsTabPanel. The drawer
 *   (IssueDrawer) passes `drawer`; the Stage issue tab passes `page`. The
 *   shells own only routing and frame chrome (title row, scrim, close).
 * - **rail** — compact inline expansion: shell + active conversation +
 *   one action strip. (Adoption in the deck tree's FeatureItem is tracked
 *   in #2962; the density is complete and tested here.)
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';

import type { Agent } from '../../types';
import type { DerivedIssueState } from '../../types';
import { roleOfAgentId, type SessionAgent } from '../../lib/agentConversation';
import { useConnectionState } from '../../lib/connectionState';
import { cn } from '../../lib/utils';
import { DrawerAgentSession, pickDefaultSessionId } from '../drawer/DrawerAgentSession';
import { useIssueTasksBadge } from '../drawer/useDrawerData';
import { IssueActionMenu } from '../IssueActionMenu';
import { IssueDetailShell } from './IssueDetailShell';
import { IssueDrawerDetails } from './IssueDrawerDetails';
import { IssueSessionList } from './IssueSessionList';
import { useActivityQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { SpecialistStrip } from './SpecialistStrip';
import { deriveSpecialistChips } from './deriveSpecialists';
import { useIssueConversations } from './useIssueConversations';
import { useIssueRepositories } from './useIssueRepositories';
import { CLEAR_OF_STICKY_CLASS } from './clearOfSticky';
import { followQuestionRoom } from './followQuestionRoom';
import { followTabRoom } from './followTabRoom';
import { QuestionButton } from './QuestionButton';
import { showTabStart } from './showTabStart';
import { useReviewSessions } from './useReviewSessions';
import { IssueSkillsTabPanel } from '../skills/SkillOverridesSections';
import { useIssueSkillOverrideCount } from '../skills/useIssueSkillOverrideCount';
import { IssuePipelineStrip } from '../issue-view/IssuePipelineStrip';
import { IssueChecksChip } from '../issue-view/IssueChecksChip';
import { useDeftIssueSummary } from '../deft/queries';
import { DeftDecisionsTab } from '../deft/DeftDecisionsTab';
import { IssueTopBand } from '../issue-view/IssueTopBand';
import { useAnswerCards } from '../issue-view/useAnswerCards';
import { IssueMessageDock } from '../issue-view/IssueMessageDock';
import { shownSession } from '../issue-view/shownSession';
import { ISSUE_DETAIL_TABS, entryClickValue, resolveIssueTab, shownIssueTab, type FolderState, type IssueTabValue, type SessionView } from './issueTabs';
import { issueWorkspaceRows, useWorkspaceRegistryRead } from '../frame/workspaceRegistry';
import { FolderTab } from './FolderTab';
import { useProjectResolver } from '../../lib/selectors/projectOf';
import { TaskNotesPanel } from '../team-social/TaskNotesPanel';
import { useSharedProjects } from '../team-social/teamSocialApi';
import { GatherTicketWork } from '../workspace/GatherTicketWork';
import { RepositoriesTab } from './RepositoriesTab';
import {
  IssueActivityBody,
  IssueChangesBody,
  IssueDiscussionBody,
  IssuePlanBody,
  IssueTasksBody,
} from './IssueDetailTabBodies';

export type IssueDetailDensity = 'drawer' | 'page' | 'rail';

export { ISSUE_DETAIL_TABS };

export type IssueDetailTabId = IssueTabValue;

export interface IssueDetailProps {
  issueId: string;
  density: IssueDetailDensity;
  agents: Agent[];
  derived?: DerivedIssueState | undefined;
  /** Controlled tab (the drawer's store owns it). */
  tab: string;
  onSelectTab: (tab: IssueDetailTabId) => void;
  /** Agent to select in the Conversation/Terminal panes (the drawer's `?agent=` deep link). */
  focusAgentId?: string | undefined;
  /** "3/13" badge on the Tasks tab. Omitted: the chip reads the tasks query itself. */
  tasksBadge?: string | undefined;
  /** Conversation pane height in px (rail density). Default 420. */
  conversationHeight?: number | undefined;
  /** Render the tab strip? Default true. Both shells show the strip; no
   *  shell passes `false` any more (PAN-5246). */
  showTabs?: boolean | undefined;
  /** Shell-specific block at the end of the Details tab. The Stage tab passes its launch composition. */
  detailsFooter?: ReactNode;
  /** Shell-specific controls at the end of the row of tabs, while the whole issue scrolls. */
  rowEnd?: ReactNode;
  className?: string;
}

/** `planning-pan-78` is not an agent of PAN-7: the issue's id ends there, or a hyphen follows. */
function isAgentOfIssue(agentId: string, issueId: string): boolean {
  const issue = issueId.toLowerCase();
  return ['planning', 'agent', 'strike'].some((prefix) => `${agentId}-`.startsWith(`${prefix}-${issue}-`));
}

/** The panel is the first thing in the scrolling body, and the button that opens it can be far down (PAN-8029). */
function showFromTheTop(panel: HTMLDivElement | null) {
  panel?.parentElement?.scrollTo({ top: 0 });
}

function tabLabel(tab: string) {
  return tab.replace(/-/g, ' ').replace(/\b\w/g, (match) => match.toUpperCase());
}

function TabPlaceholder({ tab }: { tab: string }) {
  return (
    <div data-testid={`drawer-tab-panel-${tab}`} className="rounded-[var(--radius)] border border-dashed border-border bg-card/60 p-[18px]">
      <div className="mb-[8px] text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
        {tabLabel(tab)}
      </div>
      <p className="text-[13px] leading-6 text-muted-foreground">
        This drawer section will appear here as data streams in.
      </p>
    </div>
  );
}

/** The Tasks chip's own count when the shell passes no `tasksBadge` (D-10). */
function TasksCount({ issueId }: { issueId: string }) {
  return <>{useIssueTasksBadge(issueId)}</>;
}

/** Tab count chip: a squared mono chip, never a pill. */
const TAB_COUNT_CHIP_CLASS = 'ml-[6px] rounded-[4px] border border-border px-[4px] font-mono-ui text-[10.5px] leading-[15px] text-muted-foreground';

/** The places at the end of the row of tabs, in px: the shell's ✕ and "Question" (PAN-8234). */
const ROW_CLOSE_WIDTH = 44;
const QUESTION_WIDTH = 90;
/** The row's padding is this much more than the distance of its buttons to the edge. */
const ROW_END_INSET = 5;

function IssueDetailTabs({ issueId, tab, onSelectTab, tasksBadge, skillsBadge, hiddenTabIds, endWidth }: {
  issueId: string;
  tab: string;
  onSelectTab: (tab: IssueDetailTabId) => void;
  tasksBadge?: string | undefined;
  /** Count of skill overrides for this issue; the chip shows only above zero. */
  skillsBadge?: number | null | undefined;
  /** Tab ids this density does not show. */
  hiddenTabIds?: ReadonlySet<string> | undefined;
  /** While the whole issue scrolls, the width that the last line of the row keeps free for the buttons at its end. */
  endWidth: number;
}) {
  return (
    <nav data-component="drawer-tabs" data-testid="drawer-tabs" className="border-b border-border bg-background px-[12px]" role="tablist" aria-label="Issue sections">
      <div className={cn('flex min-w-0 flex-wrap items-center', endWidth > 0 && 'whole-scroll:items-end')}>
        {ISSUE_DETAIL_TABS.filter((entry) => !hiddenTabIds?.has(entry.id)).map((entry) => {
          const active = resolveIssueTab(tab)?.entry === entry.id;
          return (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`drawer-tab-${entry.id}`}
              className={cn(
                'relative flex shrink-0 items-center h-[34px] px-[10px] text-[13px] font-medium text-muted-foreground transition-colors hover:text-foreground',
                active && 'text-foreground',
              )}
              onClick={() => onSelectTab(entryClickValue(entry.id, tab))}
            >
              {entry.label}
              {entry.id === 'tasks' ? (
                <span data-testid="drawer-tab-tasks-count" className={TAB_COUNT_CHIP_CLASS}>
                  {tasksBadge ?? <TasksCount issueId={issueId} />}
                </span>
              ) : null}
              {entry.id === 'skills' && typeof skillsBadge === 'number' && skillsBadge > 0 ? (
                <span data-testid="drawer-tab-skills-count" title="Skills changed for this issue" className={TAB_COUNT_CHIP_CLASS}>
                  {skillsBadge}
                </span>
              ) : null}
              {active ? <span data-testid="drawer-tab-active-underline" className="absolute bottom-0 left-[10px] right-[10px] h-[2px] bg-primary" /> : null}
            </button>
          );
        })}
        {/* PAN-8234: always as wide as what stands at the end of the row, so that no tab moves when a button appears. */}
        {endWidth > 0 && <span aria-hidden className="ml-auto hidden h-[34px] shrink-0 max-sm:h-[44px] whole-scroll:block" style={{ width: endWidth }} />}
      </div>
    </nav>
  );
}

export function IssueDetail({ issueId, density, agents, derived, tab, onSelectTab, focusAgentId, tasksBadge, conversationHeight = 420, showTabs = true, detailsFooter, rowEnd, className }: IssueDetailProps) {
  // PAN-6824: a supervised handoff works in a conversation, not an agent. PAN-7324: the rows of the agents
  // that the snapshot has are left out here, so a finished agent it dropped still shows.
  const { conversations: everyConversation, state: conversationsState } = useIssueConversations(issueId);
  const conversations = everyConversation.filter((conversation) => !agents.some((agent) => agent.id === conversation.tmuxSession));
  // Selected agent or linked conversation for the Conversation/Terminal panes. Owned here so the
  // choice survives a Conversation ⇄ Terminal switch; falls back to the
  // default pick whenever the selection is cleared or no longer matches.
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(focusAgentId ?? null);
  useEffect(() => {
    if (focusAgentId) setSelectedAgentId(focusAgentId);
  }, [focusAgentId]);
  // PAN-7871: a link can name an agent that has ended and is in no list. Its transcript needs only its id.
  // Until both lists have loaded, an agent that still runs would look ended here.
  const listsLoaded = useConnectionState((state) => state.liveSnapshot) && conversationsState !== 'loading';
  const endedAgent = listsLoaded && focusAgentId && isAgentOfIssue(focusAgentId, issueId)
    && !agents.some((agent) => agent.id === focusAgentId)
    && !conversations.some((conversation) => conversation.name === focusAgentId)
    ? { id: focusAgentId, issueId, role: roleOfAgentId(focusAgentId), status: 'stopped' }
    : null;
  // Only for the session views: the phase strip and the status sentence describe the issue's current agents.
  const sessionAgents: readonly SessionAgent[] = endedAgent ? [...agents, endedAgent] : agents;
  const selectionExists = sessionAgents.some((agent) => agent.id === selectedAgentId)
    || conversations.some((conversation) => conversation.name === selectedAgentId);
  const effectiveAgentId = selectedAgentId && selectionExists ? selectedAgentId : pickDefaultSessionId(agents, conversations, issueId);

  // PAN-8083: every press that opens a tab goes through here, so that an issue that scrolls as a whole shows the start of it. Never
  // call it from an effect: a tab that the state chooses, or a question that arrives, moves nothing.
  // State, not a ref: `selectTab` goes into helpers that run during the render, and there a ref stops the React Compiler.
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const selectTab = (next: IssueDetailTabId) => {
    onSelectTab(next);
    // In the next frame the new tab is on the page.
    requestAnimationFrame(() => showTabStart(body));
  };

  // C-DETAIL: the phase rail and specialist strip double as the per-agent
  // conversation switcher — click a phase/specialist, talk to it.
  const openAgentConversation = (agentId: string) => {
    setSelectedAgentId(agentId);
    selectTab('conversation');
  };

  // PAN-5244 Skills tab: a cache-only badge, and a tab that hides itself when
  // the panel reports the issue has no project.
  const skillsCount = useIssueSkillOverrideCount(issueId);
  // Keyed by issue id, so it resets by itself when the drawer switches issues.
  const [skillsUnavailableFor, setSkillsUnavailableFor] = useState<string | null>(null);
  const skillsUnavailable = skillsUnavailableFor === issueId;
  const markSkillsUnavailable = useCallback(() => setSkillsUnavailableFor(issueId), [issueId]);
  useEffect(() => {
    // FR-14: a hidden tab cannot stay selected (also covers a ?tab=skills deep link).
    if (skillsUnavailable && tab === 'skills') onSelectTab('conversation');
  }, [skillsUnavailable, tab, onSelectTab]);

  const { isDeft } = useDeftIssueSummary(issueId);
  // The current review run's sessions, as the server filters them (PAN-5939).
  const reviewSessions = useReviewSessions(issueId);
  const activity = useActivityQuery(issueId);
  // PAN-6521: the issue's project, and whether it is shared with a team (from GET /api/team/me).
  const projects = useProjectResolver();
  const teamProject = projects.issue(issueId) ?? null;
  const sharedProjects = useSharedProjects();
  const teamShared = sharedProjects.keys.has(teamProject ?? '');
  // PAN-8029: every view of the tab below reads `shownTab`; only the gather panel reads the address's own value.
  const repositories = useIssueRepositories(issueId);
  // PAN-8030: only the full page has the tab Folder. An issue without a registered project has no full page, so there the drawer has it.
  const folders = useWorkspaceRegistryRead();
  const hasFolderTab = density === 'page' || (projects.settled && teamProject === null);
  const folderRow = hasFolderTab ? issueWorkspaceRows(folders.rows, issueId)[0] ?? null : null;
  const folderState: FolderState = folderRow ? 'here' : !hasFolderTab || folders.state === 'ready' ? 'none' : folders.state;
  const shownTab = shownIssueTab(tab, repositories.state, folderState);
  const showFolder = folderRow !== null || shownTab === 'folder';
  const showRepositories = repositories.state === 'several'
    || (repositories.state === 'unreadable' && teamProject !== null)
    || shownTab === 'repositories';
  const hiddenTabIds = useMemo(() => {
    const hidden = new Set<string>();
    if (skillsUnavailable) hidden.add('skills');
    if (!isDeft) hidden.add('decisions');
    // PAN-6521: the Team tab exists only for a project shared with a team.
    if (!teamShared) hidden.add('team');
    if (!showRepositories) hidden.add('repositories');
    if (!showFolder) hidden.add('folder');
    return hidden;
  }, [skillsUnavailable, isDeft, teamShared, showRepositories, showFolder]);

  // Drawer and page density: the reviewers row under the conversation
  // header, only while a review agent is selected (D-8). Rail density never
  // renders the conversation-header layout, so it never shows this row.
  // A quick-mode review has no convoy lanes, so it has no row at all.
  const activeAgent = sessionAgents.find((agent) => agent.id === effectiveAgentId) ?? null;
  const reviewerChips = activeAgent?.role === 'review' ? deriveSpecialistChips(reviewSessions) : [];
  const reviewersRow = reviewerChips.length > 0 ? (
    <div data-section="SpecialistStrip" className="shrink-0 border-b border-border px-[20px] py-[8px]">
      <SpecialistStrip
        specialists={reviewerChips}
        activeId={/-review-([a-z]+)$/i.exec(effectiveAgentId ?? '')?.[1]?.toLowerCase() ?? null}
        onSelect={(chip) => {
          const agent = agents.find((candidate) => candidate.id.toLowerCase().endsWith(`-review-${chip.id.toLowerCase()}`));
          if (agent) openAgentConversation(agent.id);
        }}
      />
    </div>
  ) : null;

  const shell = (
    <IssueDetailShell
      issueId={issueId}
      agents={agents}
      reviewerSessions={reviewSessions}
      activeAgentId={tab === 'conversation' || tab === 'session' ? effectiveAgentId : null}
      onOpenAgentConversation={openAgentConversation}
    />
  );

  const sessionPane = (
    view: SessionView,
    onChangeView?: (view: SessionView) => void,
    drawerLayout = false,
  ) => (
    // The wrapper must be a constrained flex column (min-h-0 + flex-1): as a
    // plain block div its min-height:auto content floor blew out the grid
    // cell, so MessagesTimeline's overflow-y:auto never engaged and the
    // drawer conversation could not scroll (clipped by the drawer aside).
    // PAN-6327 D-9: the Active agent card left Overview; its marker and the
    // drawer's #active-agent scroll target now live on the Conversation tab.
    // PAN-8083: while the whole issue scrolls, the pane's parent has no height, and the `0%` basis of `flex-1` would then give it
    // the height of the whole transcript; with `0px` it keeps its 400 px, which the virtualized transcript needs.
    // PAN-8234: 540 px while a card waits, for short windows and for long lists of sessions.
    <div id={density === 'drawer' ? 'active-agent' : undefined} data-section="DrawerAgentSession" className={cn('flex min-h-0 flex-1 flex-col', drawerLayout && 'whole-scroll:shrink-0 whole-scroll:basis-[0px]', drawerLayout && (cardOpen ? 'whole-scroll:min-h-[540px]' : 'whole-scroll:min-h-[400px]'))}><div data-section="DrawerActiveAgent" className="contents"><DrawerAgentSession
      view={view}
      agents={sessionAgents}
      conversations={conversations}
      conversationsState={conversationsState}
      agentId={effectiveAgentId}
      onSelectAgent={setSelectedAgentId}
      onChangeView={onChangeView}
      issueId={issueId}
      sections={activity.data?.sections}
      {...(drawerLayout ? { layout: 'conversation-header' as const, belowHeader: reviewersRow } : {})}
    /></div></div>
  );
  const conversationPane = sessionPane('conversation');
  const session = shownSession(sessionAgents, conversations, effectiveAgentId);

  const resolved = resolveIssueTab(shownTab);
  const entry = resolved?.entry ?? null;
  const sessionTab = entry === 'session';

  // PAN-8234: while a card waits and the whole issue scrolls, the Conversation tab gets the room below the row of tabs,
  // and "Question" in the row leads back to the card. Without one, the tab keeps its height and its input stays in sight.
  const cardOpen = useAnswerCards(issueId).length > 0;
  // PAN-8265: from 640 px on, a card that leaves the tab too little room makes the whole issue scroll. Before the effect
  // below, which measures the row and the message box of that layout.
  useLayoutEffect(() => {
    if (!body || !cardOpen) return;
    return followQuestionRoom(body);
  }, [body, cardOpen]);
  useLayoutEffect(() => {
    if (!body || !sessionTab || !cardOpen) return;
    return followTabRoom(body);
  }, [body, sessionTab, cardOpen]);
  const rowEndWidth = (cardOpen ? QUESTION_WIDTH : 0) + (rowEnd ? ROW_CLOSE_WIDTH : 0);

  if (density === 'rail') {
    // Compact inline expansion: rail + active conversation + one action strip.
    return (
      <div data-component="issue-detail" data-density="rail" className={className}>
        <div data-section="PhaseTimeline">{shell}</div>
        <div className="mt-2 min-h-0 overflow-hidden" style={{ height: conversationHeight }}>{conversationPane}</div>
        <div className="mt-2" data-section="IssueDetailActionStrip">
          <IssueActionMenu issueId={issueId} mode="primary-strip" className="flex items-center gap-1" />
        </div>
      </div>
    );
  }

  return (
    // PAN-8083: with `whole-scroll:` this and the tab's body are as high as their content, so only the shell scrolls.
    <div data-component="issue-detail" data-density={density} data-tab={entry ?? undefined} data-view={resolved?.view ?? undefined} className={cn('flex min-h-0 flex-1 flex-col whole-scroll:shrink-0 whole-scroll:basis-auto', className)}>
      <div data-section="Pipeline Band" className="contents">
        <div data-section="PhaseTimeline" className="shrink-0 pb-[8px] pl-[14px] pr-[16px]">
          <IssuePipelineStrip
            issueId={issueId}
            agents={agents}
            activeAgentId={sessionTab ? effectiveAgentId : null}
            onOpenAgentConversation={openAgentConversation}
          >
            <IssueChecksChip issueId={issueId} checks={derived?.pr?.checks} />
          </IssuePipelineStrip>
        </div>
      </div>
      <IssueTopBand issueId={issueId} agents={agents} onOpenAgentConversation={openAgentConversation} onOpenOverview={() => selectTab('overview')} keyHints={density === 'drawer'} />
      {showTabs && (
        <div data-section="Detail Tabs" className="contents">
          <div data-section="DrawerTabs" className="whole-scroll:sticky whole-scroll:top-0 whole-scroll:z-40">
            <IssueDetailTabs
              issueId={issueId}
              tab={shownTab}
              onSelectTab={selectTab}
              tasksBadge={tasksBadge}
              skillsBadge={skillsCount}
              hiddenTabIds={hiddenTabIds}
              endWidth={rowEndWidth > 0 ? rowEndWidth - ROW_END_INSET : 0}
            />
            {/* Beside the `tablist`, not in it: that may hold only tabs. The sticky wrapper is its containing block. */}
            {rowEndWidth > 0 ? (
              <div data-row-end className="absolute bottom-[1px] right-[7px] hidden h-[34px] items-center max-sm:h-[44px] whole-scroll:flex">
                {cardOpen ? <QuestionButton from={body} /> : null}
                {rowEnd}
              </div>
            ) : null}
          </div>
        </div>
      )}
      {/* It keeps `overflow-auto`, so that a wide table scrolls sideways. While the whole issue scrolls, nothing limits its height (PAN-8083). */}
      <div ref={setBody} className={cn('flex min-h-0 min-w-0 flex-1 flex-col whole-scroll:shrink-0 whole-scroll:basis-auto', !sessionTab && 'overflow-auto px-[22px] py-[18px]', sessionTab && cardOpen && 'whole-scroll:min-h-[var(--tab-room,0px)]', CLEAR_OF_STICKY_CLASS)}>
        {/* Before the tab's own body, so that it stays mounted when an attach turns one repository into several. */}
        {tab === 'gather' ? (
          <div ref={showFromTheTop} data-section="Gather panel" className="mb-[18px]">
            <GatherTicketWork key={issueId} issueId={issueId} members={repositories.members} onClose={() => selectTab('repositories')} />
          </div>
        ) : null}
        {entry === 'session' ? (
            <div data-section="Session tab" className="contents">
              <IssueSessionList issueId={issueId} sections={activity.data?.sections} agents={sessionAgents} conversations={everyConversation} selectedId={effectiveAgentId} onSelect={setSelectedAgentId} />
              {sessionPane(resolved?.view === 'terminal' || resolved?.view === 'short' ? resolved.view : 'conversation', selectTab, true)}
            </div>
          )
          : entry === 'tasks' ? (
            <div data-section="TasksRail / TasksTab" className="contents">
              <IssueTasksBody issueId={issueId} />
            </div>
          )
          : entry === 'plan' ? (
            <div data-section="Plan / Activity / Discussion tabs" className="contents">
              <IssuePlanBody issueId={issueId} value={resolved!.value} onSelect={selectTab} />
            </div>
          )
          : entry === 'changes' ? (
            <div data-section="Changes tab" className="contents">
              <IssueChangesBody issueId={issueId} value={resolved!.value} onSelect={selectTab} />
            </div>
          )
          : entry === 'repositories' ? (
            <div data-section="Repositories tab" className="contents">
              <RepositoriesTab issueId={issueId} onOpenTab={selectTab} />
            </div>
          )
          : entry === 'folder' ? (
            <div data-section="Folder tab" className="contents">
              <FolderTab
                folder={folderRow ?? (folderState === 'failed' ? 'failed' : 'loading')}
                onRetry={folders.refetch}
                terminal={session ? sessionPane('terminal') : listsLoaded ? null : <p className="text-[13px] text-muted-foreground">Loading the sessions…</p>}
              />
            </div>
          )
          : entry === 'activity' ? (
            <div data-section="Plan / Activity / Discussion tabs" className="contents">
              <IssueActivityBody issueId={issueId} value={resolved!.value} onSelect={selectTab} />
            </div>
          )
          : entry === 'discussion' ? (
            <div data-section="Plan / Activity / Discussion tabs" className="contents">
              <IssueDiscussionBody issueId={issueId} />
            </div>
          )
          : entry === 'team' ? (
            // A project that is not shared renders the panel's not-shared state (a direct tab=team link).
            <div data-section="Team tab" className="contents">
              {/* While GET /api/team/me loads, a direct tab=team link must not claim the project is not shared. */}
              {sharedProjects.loading && !teamShared ? (
                <span className="text-[11px] text-muted-foreground">Loading notes…</span>
              ) : (
                <TaskNotesPanel projectKey={teamShared ? teamProject : null} issueId={issueId} audience="operator" />
              )}
            </div>
          )
          : entry === 'decisions' ? <DeftDecisionsTab issueId={issueId} />
          : entry === 'skills' && !skillsUnavailable ? <IssueSkillsTabPanel issueId={issueId} onUnavailable={markSkillsUnavailable} />
          : entry === 'overview' ? (
            <IssueDrawerDetails
              issueId={issueId}
              agents={agents}
              onOpenAgentConversation={openAgentConversation}
              session={session}
              listsLoaded={listsLoaded}
              onOpenTab={selectTab}
              skillsAvailable={!skillsUnavailable}
              skillsCount={skillsCount}
              footer={detailsFooter}
            />
          ) : <TabPlaceholder tab={tab} />}
      </div>
      {/* PAN-8083: a wrapper only while the whole issue scrolls, where the message box stays at the bottom. No `overflow` here: the
          box's menus open upwards out of it. The failed messages get a limit that a parent without a height still gives. */}
      <div data-message-dock className="contents whole-scroll:sticky whole-scroll:bottom-0 whole-scroll:z-40 whole-scroll:block whole-scroll:bg-background whole-scroll:[&_[data-failed-messages]]:max-h-[40vh]">
        <IssueMessageDock
          issueId={issueId}
          entry={entry}
          view={resolved?.view ?? null}
          session={session}
          folderFailed={folderState === 'failed'}
          listsLoaded={listsLoaded}
          projectKey={teamProject}
          onOpenConversation={openAgentConversation}
        />
      </div>
    </div>
  );
}
