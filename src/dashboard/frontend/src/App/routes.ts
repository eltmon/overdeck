import { phoneIssueSheetPath } from '@overdeck/contracts';
import type { ViewMode as ConversationViewMode } from '../components/chat/ConversationPanel';
import type { Tab } from '../components/Header';
import { LEGACY_WORK_PATHS, WORK_TAB_BY_VIEW, normalizeLegacyWorkUrl } from '../lib/work/workRoute';

export const LAST_TAB_STORAGE_KEY = 'overdeck:last-tab';

export const TAB_PATHS: Record<Tab, string> = {
  home: '/',
  loop: '/work/loop',
  pipeline: '/work/list',
  kanban: '/work/board',
  'command-deck': '/command-deck',
  agents: '/agents',
  orders: '/orders',
  flywheel: '/flywheel',
  backlog: '/backlog',
  resources: '/resources',
  knowledge: '/knowledge',
  autopreso: '/autopreso',
  activity: '/activity',
  metrics: '/work/analytics',
  usage: '/usage',
  skills: '/skills',
  context: '/context',
  health: '/health',
  settings: '/settings',
  bots: '/bots',
  feedback: '/work/feedback',
  'god-view': '/god-view',
  deacon: '/deacon',
  sessions: '/sessions',
  'awaiting-merge': '/awaiting-merge',
  'workspace-new': '/workspaces/new',
  workspaces: '/workspaces',
  'project-new': '/projects/new',
  projects: '/projects',
  'project-browse': '/projects/browse',
  workspace: '/workspace',
  epic: '/epics',
};

const PATH_TO_TAB: Record<string, Tab> = {
  ...Object.fromEntries(
    Object.entries(TAB_PATHS).map(([tab, path]) => [path, tab as Tab])
  ) as Record<string, Tab>,
};

export function getLastTab(): Tab | null {
  if (typeof window === 'undefined') return null;
  try {
    const value = window.localStorage.getItem(LAST_TAB_STORAGE_KEY) as Tab | null;
    // PAN-8029: `/workspace` without an id is an empty page, so that tab comes back as the list of workspaces.
    if (value === 'workspace') return 'workspaces';
    if (value && value in TAB_PATHS) return value;
  } catch {
    // ignore
  }
  return null;
}

export function getTabFromPath(): Tab {
  const path = window.location.pathname;
  if (path.startsWith('/conv/')) return 'command-deck';
  // PAN-1234: until /issues/:id has found its project, and for an issue without one, the user's last
  // surface shows, defaulting to Pipeline when there is no prior tab.
  if (path.startsWith('/issues/')) {
    return getLastTab() ?? 'pipeline';
  }
  // Cockpit deep-link: /command-deck/<project>/<issue> (PAN-2005). The bare
  // /command-deck is matched by PATH_TO_TAB below; the nested form needs the prefix.
  if (path.startsWith('/command-deck/')) return 'command-deck';
  // PAN-1990: /workspace/<id> deep-link into the Workspace view.
  if (path.startsWith('/workspace/')) return 'workspace';
  // PAN-7139: /epics/<key> is the page of one epic.
  if (path.startsWith('/epics/')) return 'epic';
  const tab = PATH_TO_TAB[path];
  if (tab) return tab;
  // PAN-6510: a legacy Work path (/board, /pipeline, /loop, /metrics, /work) still names its view.
  if (Object.prototype.hasOwnProperty.call(LEGACY_WORK_PATHS, path)) return WORK_TAB_BY_VIEW[LEGACY_WORK_PATHS[path]];
  return 'home';
}

/**
 * What a page load of /issues/:id opens (PAN-8027): the full page. A click inside the dashboard opens the drawer and
 * never comes here. Simple mode keeps the simple issue page until PAN-8033, except for what that page does not have:
 * the session of one agent (`?agent=`, PAN-6014), the repositories and their gather panel (PAN-8029), and the folder
 * (PAN-8030).
 */
export function issueRouteSurface(mode: 'simple' | 'advanced', search = window.location.search): 'simple-page' | 'full-page' {
  const params = new URLSearchParams(search);
  const onlyOnFullPage = params.has('agent') || ['repositories', 'gather', 'folder'].includes(params.get('tab') ?? '');
  return mode === 'simple' && !onlyOnFullPage ? 'simple-page' : 'full-page';
}

/**
 * Where a phone goes for /issues/:id, or null (PAN-8027). A phone is a coarse pointer and a short screen side under
 * 600 px, so a tablet and a narrow window on a desktop are none.
 */
export function phoneIssueAddress(
  location: { pathname: string },
  device: { coarsePointer: boolean; screenWidth: number; screenHeight: number },
): string | null {
  const issueId = getIssueIdFromPath(location.pathname);
  const phone = device.coarsePointer && Math.min(device.screenWidth, device.screenHeight) < 600;
  return issueId && phone ? phoneIssueSheetPath(issueId) : null;
}

/** Extract issue id from /issues/:id direct-link routes. */
export function getIssueIdFromPath(path = window.location.pathname): string | null {
  const match = path.match(/^\/issues\/([^/]+)$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1] ?? '');
  } catch {
    return match[1] ?? null;
  }
}

/**
 * Parse a cockpit deep-link `/command-deck/<project>/<issue>` into its parts, or
 * null when the path is not a cockpit route. Lets a reload/bookmark/back-button
 * restore the exact issue cockpit tab (panes are otherwise localStorage-only).
 */
export function getCockpitRouteFromPath(path = window.location.pathname): { project: string; issue: string } | null {
  const m = path.match(/^\/command-deck\/([^/]+)\/([^/]+)$/);
  if (!m) return null;
  const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
  return { project: dec(m[1] ?? ''), issue: dec(m[2] ?? '') };
}

/**
 * Parse a project-home deep-link `/command-deck/<project>`. The issue cockpit
 * route is handled separately by getCockpitRouteFromPath.
 */
export function getCommandDeckProjectRouteFromPath(path = window.location.pathname): string | null {
  const m = path.match(/^\/command-deck\/([^/]+)$/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1] ?? '');
  } catch {
    return m[1] ?? null;
  }
}

/**
 * Parse a workspace deep-link `/workspace/<id>` (PAN-1990). Mirrors the
 * cockpit deep-link pattern so a reload/bookmark restores the exact
 * workspace view.
 */
export function getWorkspaceRouteFromPath(path = window.location.pathname): string | null {
  const m = path.match(/^\/workspace\/([^/]+)$/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1] ?? '');
  } catch {
    return m[1] ?? null;
  }
}

/** The ticket key of `/epics/<key>` (PAN-7139), upper case; null for another path and for `/epics` itself. */
export function getEpicRouteFromPath(path = window.location.pathname): string | null {
  const m = path.match(/^\/epics\/([^/]+)$/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1] ?? '').toUpperCase();
  } catch {
    return (m[1] ?? '').toUpperCase();
  }
}

/** Preserve the optional project preset on the routed workspace creation page. */
export function getNewWorkspaceProjectFromSearch(search = window.location.search): string | null {
  const project = new URLSearchParams(search).get('project')?.trim();
  return project || null;
}

/** Preserve the optional mode preset on the routed project creation page (PAN-3836). */
export function getNewProjectModeFromSearch(search = window.location.search): 'clone' | 'existing' | 'new' | null {
  const mode = new URLSearchParams(search).get('mode');
  return mode === 'clone' || mode === 'existing' || mode === 'new' ? mode : null;
}

/**
 * Optional same-origin path to return to after a project is created from another
 * page (the workspace page passes `returnTo=/workspaces/new`). Only a plain
 * absolute path is accepted; protocol-relative or external values are dropped.
 */
export function getNewProjectReturnToFromSearch(search = window.location.search): string | null {
  const raw = new URLSearchParams(search).get('returnTo');
  if (!raw || !raw.startsWith('/') || raw.startsWith('//')) return null;
  return raw;
}

/** Where App lands after a project is created: back to the workspace page when it asked for it, else the command deck. */
export function getProjectCreatedNavigation(projectKey: string, returnTo = getNewProjectReturnToFromSearch()): { tab: Extract<Tab, 'workspace-new' | 'command-deck'>; path: string; state: Record<string, unknown> } {
  if (returnTo?.startsWith('/workspaces/new')) {
    return { tab: 'workspace-new', path: `/workspaces/new?project=${encodeURIComponent(projectKey)}`, state: { tab: 'workspace-new' } };
  }
  return { tab: 'command-deck', path: `/command-deck/${encodeURIComponent(projectKey)}`, state: { tab: 'command-deck', project: projectKey } };
}

export function getConversationViewModeFromSearch(search = window.location.search): ConversationViewMode {
  const view = new URLSearchParams(search).get('view');
  return view === 'terminal' ? 'terminal' : 'conversation';
}

export function getSessionKeyFromSearch(search = window.location.search): string | null {
  const raw = new URLSearchParams(search).get('session');
  if (!raw) return null;
  const decoded = raw.trim();
  return /^(discovered|managed-archived):\d+$/.test(decoded) ? decoded : null;
}

export type ConversationViewModeMap = Record<string, ConversationViewMode>;

export function parseConversationViewModes(search = window.location.search): ConversationViewModeMap {
  const raw = new URLSearchParams(search).get('views');
  if (!raw) return {};

  return raw
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
    .reduce<ConversationViewModeMap>((acc, entry) => {
      const [id, mode] = entry.split(':');
      if (!id) return acc;
      acc[id] = mode === 'terminal' ? 'terminal' : 'conversation';
      return acc;
    }, {});
}

export function serializeConversationViewModes(viewModes: ConversationViewModeMap): string {
  return Object.entries(viewModes)
    .filter(([, mode]) => mode === 'terminal')
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([id, mode]) => `${id}:${mode}`)
    .join(',');
}

export function normalizeLegacyAwaitingMergeRoute(_path = window.location.pathname, _search = window.location.search): string | null {
  // Awaiting Merge is its own dedicated page again — no redirect to /pipeline.
  // Kept as a stub so existing imports/tests still resolve.
  return null;
}

/** Retired page paths and where they live now (PAN-6056: the Costs page folded into Usage). */
export const LEGACY_REDIRECTS: Record<string, string> = {
  '/costs': '/usage?metric=cost',
};

/** Rewrites a retired path in place (replaceState), so a bookmark lands on its new home. */
export function normalizeCurrentRoute() {
  const { pathname, search, hash } = window.location;
  const target = LEGACY_REDIRECTS[pathname];
  if (target) {
    window.history.replaceState(window.history.state, '', target);
    return;
  }
  // PAN-8029: the page of a ticket by its key is now the issue with its gather panel open.
  const ticket = getWorkspaceRouteFromPath(pathname)?.match(/^ticket:(.+)$/)?.[1];
  if (ticket) {
    window.history.replaceState(window.history.state, '', `/issues/${encodeURIComponent(ticket.toUpperCase())}?tab=gather`);
    return;
  }
  // PAN-6510: the old Board, Pipeline, Loop and Metrics paths now live under /work/<view>.
  const workUrl = normalizeLegacyWorkUrl(pathname, search, hash);
  if (workUrl) window.history.replaceState(window.history.state, '', workUrl);
}

/** Extract conversation route key from /conv/:key path, or null if not matching. */
export function getConvIdFromPath(path = window.location.pathname): string | null {
  // PAN-4650: a linked conversation's key is its linked name, `/conv/@<env>/<name>`.
  const match = path.match(/^\/conv\/([^/]+)$/) ?? path.match(/^\/conv\/(@[^/]+\/[^/]+)$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1] ?? '');
  } catch {
    return match[1] ?? null;
  }
}

export function getConversationRouteState() {
  const convId = getConvIdFromPath();
  const viewModes = parseConversationViewModes();
  const explicitViewMode = getConversationViewModeFromSearch();
  const viewMode = convId
    ? explicitViewMode === 'terminal'
      ? 'terminal'
      : viewModes[convId] ?? 'conversation'
    : 'conversation';

  if (convId && explicitViewMode === 'terminal') {
    viewModes[convId] = 'terminal';
  }

  return {
    tab: getTabFromPath(),
    convId,
    viewMode,
    viewModes,
  };
}

export function buildConversationUrl(
  id: string | null,
  viewMode: ConversationViewMode = 'conversation',
  viewModes: ConversationViewModeMap = {},
): string {
  if (!id) return '/command-deck';
  const nextViewModes = { ...viewModes };
  if (viewMode === 'terminal') {
    nextViewModes[id] = 'terminal';
  } else {
    delete nextViewModes[id];
  }

  const params = new URLSearchParams();
  if (viewMode === 'terminal') {
    params.set('view', 'terminal');
  }
  const serialized = serializeConversationViewModes(nextViewModes);
  if (serialized) {
    params.set('views', serialized);
  }
  const query = params.toString();
  return query ? `/conv/${id}?${query}` : `/conv/${id}`;
}
