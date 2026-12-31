/**
 * ConversationsSection — the left column's conversation list for the selected
 * project (PAN-5293 F-D13, PAN-7480 WI-3). The shared ConversationList fills the
 * pane: one control row (All, Favorites, sort, and ConversationsFilterMenu) stays
 * in place and the rows below it scroll. The choices are kept per project in
 * `lib/leftLists`. Clicking a row opens it in the deck from any route.
 *
 * PAN-5343 H-D2: in the All projects deck the list shows every project's
 * conversations. PAN-5883: there a project's group header opens the project's
 * deck.
 */

import { useCallback, useMemo, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { projectDeckKey } from '@overdeck/contracts';
import { ConversationList, type Conversation } from '../CommandDeck/ConversationList';
import {
  ALL_PROJECTS_KEY, conversationProjectRef, fetchProjects, isRealProjectKey, NO_PROJECT_KEY, type ConversationProjectRef,
} from '../CommandDeck/projectsData';
import { fetchRegisteredProjects, type RegisteredProject } from '../CommandDeck/UnknownProjectState';
import { useCommandDeckSelection } from '../../lib/commandDeckSelection';
import { readLastProjectKey } from '../../lib/lastProject';
import { setConversationFilters, useProjectLists } from '../../lib/leftLists';
import { selectDeckLayout, useDeckLayoutStore } from '../../lib/deckLayoutStore';
import { collectLeafIds, leafCount, type PaneLayout } from '../../lib/paneLayout';
import { selectPanesForWorkspace, usePanesStore, type WorkspacePane } from '../../lib/panesStore';
import { ConversationsFilterMenu } from './ConversationsFilterMenu';
import { useDeckNavigation } from './deck/deckNavigation';
import { useOpenConversation, useOpenConversationBeside } from './deck/useOpenConversation';
import { useProjectScope } from './deck/useProjectScope';
import { useListScroll } from './useListScroll';

const EMPTY_REGISTERED: RegisteredProject[] = [];

/**
 * PAN-5343 H-D18: conversation name → its 1-based split leaf, only while the
 * deck shows two or more leaves. Agent panes only.
 */
export function paneSlotsFor(
  layout: PaneLayout | null,
  panes: readonly WorkspacePane[],
): ReadonlyMap<string, number> | undefined {
  if (!layout || leafCount(layout) < 2) return undefined;
  const byId = new Map(panes.map((pane) => [pane.paneId, pane]));
  const slots = new Map<string, number>();
  collectLeafIds(layout).forEach((paneId, index) => {
    const pane = byId.get(paneId);
    if (pane?.paneType === 'agent' && pane.conversationId) slots.set(pane.conversationId, index + 1);
  });
  return slots.size > 0 ? slots : undefined;
}

export function ConversationsSection({ selectedProject }: { selectedProject: string | null }) {
  const { favorites, scope, origin } = useProjectLists(selectedProject).conversations;
  const scrollerRef = useRef<HTMLDivElement>(null);
  useListScroll(scrollerRef, selectedProject, 'conversations');
  const { projectConvIdSet, resolveConversationProjectName } = useProjectScope(selectedProject);
  // PAN-5343 H-D8: rows drag onto Stage panes, tagged with their own project deck.
  const deckKeyOf = useCallback(
    (conv: Conversation) => resolveConversationProjectName(conv) ?? NO_PROJECT_KEY,
    [resolveConversationProjectName],
  );
  const selectedConversation = useCommandDeckSelection((s) => s.selectedConversation);
  const openConversation = useOpenConversation(selectedProject);
  // PAN-5343 H-D5: Ctrl/Cmd+Click and Beside open beside; Open in its project switches decks.
  const openConversationBesideInDeck = useOpenConversationBeside(selectedProject);
  const openConversationInProject = useOpenConversation(null);
  const { selectProject } = useDeckNavigation();
  // The switcher's project list, read from its cache (no polling of its own).
  const { data: projects = [] } = useQuery({ queryKey: ['command-deck-projects'], queryFn: fetchProjects, staleTime: Infinity });
  const allProjects = selectedProject === ALL_PROJECTS_KEY;
  // PAN-5343 H-D3: group the All projects list by registered project (same
  // key as the switcher, so the marks match its colors).
  const { data: registeredProjects = EMPTY_REGISTERED } = useQuery({
    queryKey: ['registered-projects'],
    queryFn: fetchRegisteredProjects,
    staleTime: 60000,
  });
  const groupByProject = useCallback(
    (conv: Conversation): ConversationProjectRef => conversationProjectRef(conv, registeredProjects),
    [registeredProjects],
  );
  // The deck's in-memory layout and panes; the list never hydrates storage itself.
  const deckLayout = useDeckLayoutStore(selectDeckLayout(selectedProject ?? ''));
  const deckPanes = usePanesStore(selectPanesForWorkspace(selectedProject ?? ''));
  const paneSlots = useMemo(() => paneSlotsFor(deckLayout, deckPanes), [deckLayout, deckPanes]);
  // PAN-5883: a project header opens that project's deck on its Home pane — the
  // project switcher's destination. Headers carry the registry key; the deck key
  // is the project's name (projectDeckKey), so they can differ (a key that differs from its display name).
  const openProjectGroup = (projectKey: string) => {
    const project = registeredProjects.find((p) => p.key === projectKey);
    if (project) selectProject(projectDeckKey(project));
  };
  const showThisProject = () => {
    const last = readLastProjectKey();
    selectProject(isRealProjectKey(last) ? last : projects[0]?.name ?? NO_PROJECT_KEY);
  };

  if (selectedProject === null) {
    return <p className="px-3 py-2 text-xs text-muted-foreground">Pick a project to see its conversations and issues</p>;
  }

  return (
    <section aria-label="Conversations" data-testid="left-conversations" className="flex min-h-0 flex-1 flex-col">
      <ConversationList
        rowsRef={scrollerRef}
        botHomes
        favorites={favorites}
        onFavoritesChange={(next) => setConversationFilters(selectedProject, { favorites: next })}
        controlsEnd={(
          <ConversationsFilterMenu
            selectedProject={selectedProject}
            onShowThisProject={showThisProject}
            onShowAllProjects={() => selectProject(ALL_PROJECTS_KEY)}
          />
        )}
        selectedConversation={selectedConversation}
        onSelectConversation={openConversation}
        includeIds={allProjects ? undefined : projectConvIdSet}
        groupByProject={allProjects ? groupByProject : undefined}
        onOpenProject={allProjects ? openProjectGroup : undefined}
        paneSlots={paneSlots}
        onOpenBeside={openConversationBesideInDeck}
        onOpenInProject={openConversationInProject}
        deckKeyOf={deckKeyOf}
        scope={scope}
        originFilter={origin}
        onShowAllOrigins={() => setConversationFilters(selectedProject, { origin: 'all' })}
        onOpenArchived={openConversation}
      />
    </section>
  );
}
