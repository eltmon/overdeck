/** Owns deck route state and the final history write for explicit navigation. */
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Tab } from '../components/Header';
import type { ViewMode } from '../components/chat/ConversationPanel';
import type { Conversation } from '../components/CommandDeck/ConversationList';
import type { DeckTarget } from '../components/frame/deck/deckNavigation';
import { initialProjectKey, readAllProjectsDeck, readLastProjectKey, rememberDeckSelection } from '../lib/lastProject';
import { followIssueLink, revealLeftList } from '../lib/leftLists';
import { usePanesStore } from '../lib/panesStore';
import { revealDeckPane } from '../lib/revealDeckPane';
import { useCommandDeckSelection } from '../lib/commandDeckSelection';
import { conversationRouteKey } from '../lib/linkedConversation';
import { currentDeckPath, currentDeckHistoryMode, readDeckHistoryEntry, subscribePaneNavigation, withDeckHistoryMode, writeDeckDestination, type DeckHistoryEntry, type HistoryPane } from '../lib/deckHistory';
import { buildConversationUrl, getCockpitRouteFromPath, getCommandDeckProjectRouteFromPath, getConversationRouteState, type ConversationViewModeMap } from './routes';

const routeView = (mode: HistoryPane['viewMode']): ViewMode => mode === 'terminal' ? 'terminal' : 'conversation';
/** PAN-7480 D-6: the link in the address bar opens the list that holds what it names. `/conv/<id>` names no project. */
function revealRoute(): void {
  const cockpit = getCockpitRouteFromPath();
  if (cockpit) followIssueLink(cockpit.project, cockpit.issue);
  else if (getConversationRouteState().convId) revealLeftList(null, 'conversations');
}
const projectPath = (key: string | null) => key ? `/command-deck/${encodeURIComponent(key)}` : '/command-deck';

export function useDeckHistory(showTab: (tab: Tab) => void) {
  const queryClient = useQueryClient();
  const [initial] = useState(() => {
    const cockpit = getCockpitRouteFromPath();
    const project = getCommandDeckProjectRouteFromPath();
    return {
      route: getConversationRouteState(), cockpit, saved: readDeckHistoryEntry(),
      project: initialProjectKey({ routeProject: cockpit?.project ?? project, pathname: window.location.pathname,
        stored: readLastProjectKey(), allProjectsDeck: readAllProjectsDeck() }),
    };
  });
  const [selectedProjectKey, setSelectedProjectKey] = useState(initial.saved?.deckKey ?? initial.project.key);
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

  function conversation(id: string | null | undefined) {
    return queryClient.getQueryData<Conversation[]>(['conversations'])?.find(c => String(c.id) === id || c.name === id)
      ?? queryClient.getQueryData<Conversation>(['conversation', id]);
  }
  function paneDestination(key: string, pane: HistoryPane | undefined): { path: string; entry?: DeckHistoryEntry } {
    const id = pane?.conversationId;
    const conv = conversation(id);
    const path = pane?.paneType === 'agent' && id
      ? buildConversationUrl(conv ? conversationRouteKey(conv) : id, routeView(pane.viewMode), modesRef.current)
      : pane?.paneType === 'issue' && pane.issueId ? `${projectPath(key)}/${encodeURIComponent(pane.issueId)}` : projectPath(key);
    return { path, entry: pane ? { version: 1, deckKey: key, paneId: pane.paneId, path,
      ...(pane.paneType === 'agent' ? { viewMode: pane.viewMode ?? 'conversation' } : {}) } : undefined };
  }
  function mirrorPane(key: string, pane: HistoryPane | undefined) {
    const selection = useCommandDeckSelection.getState();
    const id = pane?.paneType === 'agent' ? pane.conversationId : undefined;
    const conv = conversation(id);
    setSelectedConvIdState(id ? (conv ? conversationRouteKey(conv) : id) : null);
    setConversationViewModeState(routeView(pane?.viewMode));
    setCockpitRouteState(pane?.paneType === 'issue' && pane.issueId ? { project: key, issue: pane.issueId } : null);
    selection.setSelectedConversation(id ?? null);
    selection.setSelectedFeature(pane?.paneType === 'issue' ? pane.issueId ?? null : null);
    commandDeckPathRef.current = projectPath(key);
  }

  function locator(path: string, key = selectedProjectKey, id?: string | null, viewMode?: ViewMode): DeckHistoryEntry | undefined {
    if (!key) return undefined;
    const store = usePanesStore.getState();
    const panes = store.panesByWorkspace[key] ?? [];
    const conv = conversation(id);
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
      const entry = locator(path, key, id, id ? viewMode : undefined);
      if (entry && id) withDeckHistoryMode('restore', () => {
        usePanesStore.getState().updatePane(entry.deckKey, entry.paneId, { viewMode });
        revealDeckPane(entry.deckKey, entry.paneId);
      });
      writeDeckDestination(path, entry);
    }
  }

  // The Stage mirrors selection separately; it never owns route writes.
  function syncSelectedConvId(id: string | null) {
    if (id === getConversationRouteState().convId) setSelectedConvIdState(id);
  }
  function setConversationViewMode(viewMode: ViewMode) {
    setConversationRoute(selectedConvId, viewMode);
  }
  function onCockpitChange(projectKey: string | null, issueId: string | null) {
    const route = getCockpitRouteFromPath();
    if (route?.project === projectKey && route?.issue === issueId) setCockpitRouteState(route);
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
    const fresh = usePanesStore.getState();
    const pane = projectName ? fresh.panesByWorkspace[projectName]?.find(p => p.paneId === fresh.activePaneByWorkspace[projectName]) : undefined;
    const destination = projectName ? paneDestination(projectName, pane) : { path };
    if (projectName) mirrorPane(projectName, pane);
    writeDeckDestination(destination.path, destination.entry);
  }

  function openInDeck(target: DeckTarget) {
    setSelectedProjectKey(target.projectKey);
    showTab('command-deck');
    if ('conversationRouteKey' in target) {
      revealLeftList(target.projectKey, 'conversations');
      const id = target.conversationRouteKey;
      const entry = locator('', target.projectKey, id);
      const pane = entry && usePanesStore.getState().panesByWorkspace[target.projectKey]?.find(p => p.paneId === entry.paneId);
      setConversationRoute(id, routeView(pane?.viewMode ?? modesRef.current[id]), true, target.projectKey);
    } else {
      const issue = 'issueId' in target ? target.issueId : null;
      if (issue) revealLeftList(target.projectKey, 'issues', issue);
      if (issue) withDeckHistoryMode('restore', () => {
        usePanesStore.getState().ensureHome(target.projectKey);
        usePanesStore.getState().addPane(target.projectKey, { paneType: 'issue', issueId: issue, label: issue });
      });
      const view = new URLSearchParams('issueId' in target
        ? { ...(target.tab ? { tab: target.tab } : {}), ...(target.agentId ? { agent: target.agentId } : {}) } : {}).toString();
      const path = issue ? `${projectPath(target.projectKey)}/${encodeURIComponent(issue)}${view ? `?${view}` : ''}` : projectPath(target.projectKey);
      commandDeckPathRef.current = path;
      setCockpitRouteState(issue ? { project: target.projectKey, issue } : null);
      setConversationRoute(null, 'conversation', false);
      const store = usePanesStore.getState();
      const pane = store.panesByWorkspace[target.projectKey]?.find(p => p.paneId === store.activePaneByWorkspace[target.projectKey]);
      const destination = issue ? { path, entry: locator(path, target.projectKey) } : paneDestination(target.projectKey, pane);
      mirrorPane(target.projectKey, pane);
      writeDeckDestination(destination.path, destination.entry);
    }
  }

  function restoreSavedPane() {
    const saved = readDeckHistoryEntry();
    if (!saved) return null;
    return withDeckHistoryMode('restore', () => {
      usePanesStore.getState().ensureHome(saved.deckKey);
      const store = usePanesStore.getState();
      const panes = store.panesByWorkspace[saved.deckKey] ?? [];
      const target = panes.find(p => p.paneId === saved.paneId);
      const pane = target ?? panes.find(p => p.paneType === 'home') ?? panes[0];
      if (target && saved.viewMode) store.updatePane(saved.deckKey, target.paneId, { viewMode: saved.viewMode });
      if (pane) revealDeckPane(saved.deckKey, pane.paneId);
      if (!target) {
        const fallback = paneDestination(saved.deckKey, pane);
        writeDeckDestination(fallback.path, fallback.entry, 'replace');
      }
      return { key: saved.deckKey, pane: target ? { ...target, viewMode: saved.viewMode ?? target.viewMode } : pane };
    });
  }

  function restoreDeckRoute() {
    const restored = restoreSavedPane();
    if (restored) {
      setSelectedProjectKey(restored.key);
      showTab('command-deck');
      mirrorPane(restored.key, restored.pane);
      return;
    }
    revealRoute();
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
    if (project && !cockpit) withDeckHistoryMode('restore', () => {
      usePanesStore.getState().ensureHome(project);
      const panes = usePanesStore.getState().panesByWorkspace[project] ?? [];
      const pane = panes.find(p => p.paneType === 'home') ?? panes[0];
      if (pane) revealDeckPane(project, pane.paneId);
      mirrorPane(project, pane);
      const fallback = paneDestination(project, pane);
      writeDeckDestination(fallback.path, fallback.entry, 'replace');
    });
  }

  const [pendingInitialLocator, setPendingInitialLocator] = useState(initial.saved);
  const initialPanes = usePanesStore(state => pendingInitialLocator ? state.panesByWorkspace[pendingInitialLocator.deckKey] : undefined);
  if (pendingInitialLocator && initialPanes) {
    const target = initialPanes.find(p => p.paneId === pendingInitialLocator.paneId);
    const pane = target ?? initialPanes.find(p => p.paneType === 'home') ?? initialPanes[0];
    const conv = conversation(pane?.conversationId);
    setPendingInitialLocator(null);
    setSelectedConvIdState(pane?.paneType === 'agent' && pane.conversationId ? (conv ? conversationRouteKey(conv) : pane.conversationId) : null);
    setConversationViewModeState(routeView(target ? pendingInitialLocator.viewMode ?? target.viewMode : undefined));
    setCockpitRouteState(pane?.paneType === 'issue' && pane.issueId ? { project: pendingInitialLocator.deckKey, issue: pane.issueId } : null);
  }

  // A reload must honor its saved pane before asynchronous route lookup settles.
  useEffect(() => {
    if (!restoreSavedPane()) revealRoute();
  }, []);

  useEffect(() => {
    function annotate() {
      if (currentDeckHistoryMode() === 'restore' || readDeckHistoryEntry() || getConversationRouteState().tab !== 'command-deck') return;
      const path = currentDeckPath();
      const route = getConversationRouteState();
      const entry = locator(path, selectedProjectKey, route.convId, route.convId ? route.viewMode : undefined);
      const cockpit = getCockpitRouteFromPath();
      if (cockpit && entry) {
        const pane = usePanesStore.getState().panesByWorkspace[entry.deckKey]?.find(p => p.paneId === entry.paneId);
        if (pane?.paneType !== 'issue' || pane.issueId !== cockpit.issue) return;
      }
      if (entry) writeDeckDestination(path, entry, 'replace');
    }
    annotate();
    const stopHydration = usePanesStore.subscribe((state, previous) => {
      // Only first hydration enriches an existing visit. A user mutation publishes
      // its own navigation after set(), and must not annotate the outgoing entry.
      if (selectedProjectKey && !previous.panesByWorkspace[selectedProjectKey]
        && state.panesByWorkspace[selectedProjectKey]) annotate();
    });
    const stopNavigation = subscribePaneNavigation(({ deckKey, pane, previous, mode }) => {
      if (mode === 'restore' || getConversationRouteState().tab !== 'command-deck') return;
      const visibleDeck = readDeckHistoryEntry()?.deckKey ?? selectedProjectKey;
      if (deckKey !== visibleDeck) return;
      if (!readDeckHistoryEntry() && previous) {
        const outgoing = paneDestination(deckKey, previous);
        writeDeckDestination(currentDeckPath(), outgoing.entry ? { ...outgoing.entry, path: currentDeckPath() } : undefined, 'replace');
      }
      const destination = paneDestination(deckKey, pane);
      writeDeckDestination(destination.path, destination.entry, mode);
      mirrorPane(deckKey, pane);
    });
    const stopQueries = queryClient.getQueryCache().subscribe(event => {
      if (event.type !== 'updated' || !['conversation', 'conversations'].includes(String(event.query.queryKey[0]))) return;
      const saved = readDeckHistoryEntry();
      // PAN-8027: under the open drawer the address also names its issue, which the pane's own path would drop.
      if (!saved || new URLSearchParams(window.location.search).has('issue')) return;
      const pane = usePanesStore.getState().panesByWorkspace[saved.deckKey]?.find(p => p.paneId === saved.paneId);
      if (pane?.paneType !== 'agent') return;
      const destination = paneDestination(saved.deckKey, pane);
      if (destination.path !== currentDeckPath()) {
        writeDeckDestination(destination.path, destination.entry, 'replace');
        mirrorPane(saved.deckKey, pane);
      }
    });
    return () => { stopHydration(); stopNavigation(); stopQueries(); };
  }, [selectedProjectKey, queryClient]);

  return { selectedProjectKey, setSelectedProjectKey, pendingStorageProjectKeyRef,
    selectedConvId, conversationViewMode, conversationViewModes, cockpitRoute, commandDeckPathRef,
    setConversationRoute, syncSelectedConvId, setConversationViewMode, onCockpitChange,
    handleSelectProject, openInDeck, restoreDeckRoute };
}
