/** Owns deck route state and the final history write for explicit navigation. */
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Tab } from '../components/Header';
import type { ViewMode } from '../components/chat/ConversationPanel';
import type { Conversation } from '../components/CommandDeck/ConversationList';
import type { DeckTarget } from '../components/frame/deck/deckNavigation';
import { initialProjectKey, readAllProjectsDeck, readLastProjectKey, rememberDeckSelection } from '../lib/lastProject';
import { usePanesStore } from '../lib/panesStore';
import { currentDeckPath, readDeckHistoryEntry, withDeckHistoryMode, writeDeckDestination, type DeckHistoryEntry } from '../lib/deckHistory';
import { buildConversationUrl, getCockpitRouteFromPath, getCommandDeckProjectRouteFromPath, getConversationRouteState, type ConversationViewModeMap } from './routes';

const projectPath = (key: string | null) => key ? `/command-deck/${encodeURIComponent(key)}` : '/command-deck';

export function useDeckHistory(showTab: (tab: Tab) => void) {
  const queryClient = useQueryClient();
  const [initial] = useState(() => {
    const cockpit = getCockpitRouteFromPath();
    const project = getCommandDeckProjectRouteFromPath();
    return {
      route: getConversationRouteState(), cockpit,
      project: initialProjectKey({ routeProject: cockpit?.project ?? project, pathname: window.location.pathname,
        stored: readLastProjectKey(), allProjectsDeck: readAllProjectsDeck() }),
    };
  });
  const [selectedProjectKey, setSelectedProjectKey] = useState(initial.project.key);
  const pendingStorageProjectKeyRef = useRef(initial.project.fromStorage ? initial.project.key : null);
  const [selectedConvId, setSelectedConvIdState] = useState(initial.route.convId);
  const [conversationViewMode, setConversationViewModeState] = useState<ViewMode>(initial.route.viewMode);
  const [conversationViewModes, setConversationViewModes] = useState<ConversationViewModeMap>(initial.route.viewModes);
  const modesRef = useRef(conversationViewModes);
  const [cockpitRoute, setCockpitRouteState] = useState(initial.cockpit);
  const commandDeckPathRef = useRef(initial.cockpit
    ? `${projectPath(initial.cockpit.project)}/${encodeURIComponent(initial.cockpit.issue)}`
    : projectPath(getCommandDeckProjectRouteFromPath()));

  useEffect(() => {
    if (selectedProjectKey !== null) rememberDeckSelection(selectedProjectKey);
  }, [selectedProjectKey]);

  function locator(path: string, key = selectedProjectKey, id?: string | null, viewMode?: ViewMode): DeckHistoryEntry | undefined {
    if (!key) return undefined;
    const store = usePanesStore.getState();
    const panes = store.panesByWorkspace[key] ?? [];
    const conv = queryClient.getQueryData<Conversation[]>(['conversations'])?.find(c => String(c.id) === id || c.name === id);
    const pane = id ? panes.find(p => p.conversationId === (conv?.name ?? id))
      : panes.find(p => p.paneId === store.activePaneByWorkspace[key]);
    return pane ? { version: 1, deckKey: key, paneId: pane.paneId, path, ...(viewMode ? { viewMode } : {}) } : undefined;
  }

  function setConversationRoute(id: string | null, viewMode: ViewMode = 'conversation', syncUrl = true, key = selectedProjectKey) {
    const next = { ...modesRef.current };
    if (id && viewMode === 'terminal') next[id] = 'terminal';
    else if (id) delete next[id];
    modesRef.current = next;
    setConversationViewModes(next);
    setSelectedConvIdState(id);
    setConversationViewModeState(id ? viewMode : 'conversation');
    if (id) setCockpitRouteState(null);
    if (syncUrl) {
      const path = id ? buildConversationUrl(id, viewMode, next) : commandDeckPathRef.current;
      writeDeckDestination(path, locator(path, key, id, id ? viewMode : undefined));
    }
  }

  // Selection mirrors are synchronization, never a user history step.
  function syncSelectedConvId(id: string | null) {
    if (!id || !getConversationRouteState().convId) return;
    withDeckHistoryMode('replace', () => setConversationRoute(id, modesRef.current[id] ?? 'conversation'));
  }
  function setConversationViewMode(viewMode: ViewMode) {
    setConversationRoute(selectedConvId, viewMode);
  }
  function onCockpitChange(projectKey: string | null, issueId: string | null) {
    if (getConversationRouteState().convId) return;
    const path = projectKey && issueId ? `${projectPath(projectKey)}/${encodeURIComponent(issueId)}` : projectPath(projectKey);
    commandDeckPathRef.current = path;
    writeDeckDestination(path, locator(path, projectKey), 'replace');
  }

  function handleSelectProject(projectName: string | null, opts?: { updateUrl?: boolean }) {
    setSelectedProjectKey(projectName);
    showTab('command-deck');
    if (opts?.updateUrl === false) return;
    withDeckHistoryMode('restore', () => {
      if (projectName) {
        usePanesStore.getState().ensureHome(projectName);
        const fresh = usePanesStore.getState();
        const home = fresh.panesByWorkspace[projectName]?.find(p => p.paneType === 'home');
        if (home) fresh.setActivePane(projectName, home.paneId);
      }
    });
    const path = projectPath(projectName);
    commandDeckPathRef.current = path;
    setCockpitRouteState(null);
    setConversationRoute(null, 'conversation', false);
    writeDeckDestination(path, locator(path, projectName));
  }

  function openInDeck(target: DeckTarget) {
    setSelectedProjectKey(target.projectKey);
    showTab('command-deck');
    if ('conversationRouteKey' in target) {
      const id = target.conversationRouteKey;
      setConversationRoute(id, modesRef.current[id] ?? 'conversation', true, target.projectKey);
    } else {
      const issue = 'issueId' in target ? target.issueId : null;
      if (issue) withDeckHistoryMode('restore', () => {
        usePanesStore.getState().ensureHome(target.projectKey);
        usePanesStore.getState().addPane(target.projectKey, { paneType: 'issue', issueId: issue, label: issue });
      });
      const path = issue ? `${projectPath(target.projectKey)}/${encodeURIComponent(issue)}` : projectPath(target.projectKey);
      commandDeckPathRef.current = path;
      setCockpitRouteState(issue ? { project: target.projectKey, issue } : null);
      setConversationRoute(null, 'conversation', false);
      writeDeckDestination(path, locator(path, target.projectKey));
    }
  }

  function restoreDeckRoute() {
    const route = getConversationRouteState();
    showTab(route.tab);
    setSelectedConvIdState(route.convId);
    setConversationViewModeState(route.viewMode);
    setConversationViewModes(route.viewModes);
    modesRef.current = route.viewModes;
    const cockpit = getCockpitRouteFromPath();
    setCockpitRouteState(cockpit);
    const project = cockpit?.project ?? getCommandDeckProjectRouteFromPath();
    commandDeckPathRef.current = cockpit ? `${projectPath(cockpit.project)}/${encodeURIComponent(cockpit.issue)}` : projectPath(project);
    if (project || window.location.pathname === '/command-deck') setSelectedProjectKey(project);
  }

  // Annotate a hydrated starting destination without adding a visit.
  useEffect(() => {
    function annotate() {
      if (readDeckHistoryEntry() || getConversationRouteState().tab !== 'command-deck') return;
      const path = currentDeckPath();
      const route = getConversationRouteState();
      const entry = locator(path, selectedProjectKey, route.convId, route.convId ? route.viewMode : undefined);
      if (entry) writeDeckDestination(path, entry, 'replace');
    }
    annotate();
    return usePanesStore.subscribe(annotate);
  }, [selectedProjectKey, queryClient]);

  return { selectedProjectKey, setSelectedProjectKey, pendingStorageProjectKeyRef,
    selectedConvId, conversationViewMode, conversationViewModes, cockpitRoute, commandDeckPathRef,
    setConversationRoute, syncSelectedConvId, setConversationViewMode, onCockpitChange,
    handleSelectProject, openInDeck, restoreDeckRoute };
}
