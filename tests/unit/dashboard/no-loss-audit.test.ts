// @vitest-environment jsdom
/**
 * PAN-1990 no-loss audit: the additive-refactor gate for docs/audits/pan-1990-surface-inventory.md.
 *
 * Each row below asserts a pre-change dashboard affordance still resolves —
 * either the same named export from the same module, or (for the one
 * genuinely-relocated affordance, predating PAN-1990) a `relocated` marker
 * pointing at its living successor, which is itself checked. Deleting an
 * export without updating its row to `relocated` fails this test.
 *
 * The CLI half of this audit — every pre-existing `pan workspace` / `pan memory`
 * verb and flag, plus the surfaces PAN-3286 adds — lives in the sibling
 * no-loss-audit-cli.test.ts. It cannot be merged into this file because the jsdom
 * environment above breaks the CLI import chain (PAN-3286 WI-9).
 */
import { describe, expect, it } from 'vitest';
// PAN-7229: these two load most of the frontend. Loaded here, that takes none of a test's 5 s.
import { ConversationPanel } from '../../../src/dashboard/frontend/src/components/chat/ConversationPanel.js';
import { LeftColumn } from '../../../src/dashboard/frontend/src/components/frame/LeftColumn.js';
import { TAB_PATHS, getTabFromPath, normalizeCurrentRoute } from '../../../src/dashboard/frontend/src/App/routes.js';

// Route-table check: every tab that existed on origin/main before PAN-1990
// keeps its exact path. PAN-1990 only adds `workspace`.
// PAN-3917 W7 deleted `/flywheel`; PAN-3964 restored it as a derived view, so it
// is back on the pre-PAN-1990 list with its original path.
// PAN-6056 relocated `costs` (`/costs`) to the `usage` tab; `/costs` redirects
// there (see the cost view row below).
// PAN-6510 relocated `pipeline`, `kanban` and `metrics` under
// `/work/<view>`; their old paths redirect there (see PAN_6510_RELOCATED_PATHS).
// PAN-8038 relocated `orders` under Backlog; its old path redirects there (see PAN_8038_RELOCATED_PATHS).
const PRE_PAN_1990_TAB_PATHS: Record<string, string> = {
  home: '/',
  flywheel: '/flywheel',
  'command-deck': '/command-deck',
  agents: '/agents',
  backlog: '/backlog',
  resources: '/resources',
  knowledge: '/knowledge',
  autopreso: '/autopreso',
  activity: '/activity',
  skills: '/skills',
  context: '/context',
  health: '/health',
  settings: '/settings',
  'god-view': '/god-view',
  deacon: '/deacon',
  sessions: '/sessions',
};

// PAN-6510: the Work views keep their tab ids; each old path still resolves to its tab
// and redirects (query kept) to its Work path.
const PAN_6510_RELOCATED_PATHS: Record<string, { tab: string; legacy: string; path: string }> = {
  pipeline: { tab: 'pipeline', legacy: '/pipeline', path: '/work/list' },
  kanban: { tab: 'kanban', legacy: '/board', path: '/work/board' },
  metrics: { tab: 'metrics', legacy: '/metrics', path: '/work/analytics' },
  'awaiting-merge': { tab: 'awaiting-merge', legacy: '/awaiting-merge', path: '/work/merge' }, // PAN-8036
};

// PAN-8038: Order books became a part of Backlog; the tab keeps its id.
const PAN_8038_RELOCATED_PATHS: Record<string, { tab: string; legacy: string; path: string }> = {
  orders: { tab: 'orders', legacy: '/orders', path: '/backlog/orders' },
};

describe('no-loss audit (PAN-1990 ac1, ac2)', () => {
  it('every pre-change tab route is preserved with its exact path', () => {
    for (const [tab, path] of Object.entries(PRE_PAN_1990_TAB_PATHS)) {
      expect(TAB_PATHS[tab as keyof typeof TAB_PATHS]).toBe(path);
    }
  });

  it('PAN-1990 and PAN-3411 add workspace routes without removing any tab', () => {
    // +3 workspace routes, +1 for `usage`, which replaced `costs` (PAN-6056),
    // +1 for `bots` (PAN-6218), +3 for the Work views (PAN-6510: pipeline, kanban
    // and metrics relocated; `loop` from PAN-6143 ended with PAN-8037), +1 for the Work view Feedback (PAN-6522),
    // +1 for the All workspaces page (PAN-6979), +1 for the epic page (PAN-7139),
    // +1 for the page Projects (PAN-7684), +1 for the page that browses an organization (PAN-7686),
    // +1 for Awaiting Merge, which became the Work view Merge (PAN-8036),
    // and +1 for `orders`, relocated under Backlog (PAN-8038).
    expect(Object.keys(TAB_PATHS).length).toBe(Object.keys(PRE_PAN_1990_TAB_PATHS).length + 15);
    expect(TAB_PATHS.projects).toBe('/projects');
    expect(TAB_PATHS['project-browse']).toBe('/projects/browse');
    expect(TAB_PATHS.epic).toBe('/epics');
    expect(TAB_PATHS.workspaces).toBe('/workspaces');
    expect(TAB_PATHS.bots).toBe('/bots');
    expect(TAB_PATHS.feedback).toBe('/work/feedback');
    expect(TAB_PATHS.workspace).toBe('/workspace');
    expect(TAB_PATHS['workspace-new']).toBe('/workspaces/new');
    expect(TAB_PATHS['project-new']).toBe('/projects/new'); // PAN-3836
  });

  it('Board, Pipeline, Metrics (PAN-6510), Merge (PAN-8036) and Order books (PAN-8038) moved, and their old paths redirect', () => {
    try {
      for (const { tab, legacy, path } of [...Object.values(PAN_6510_RELOCATED_PATHS), ...Object.values(PAN_8038_RELOCATED_PATHS)]) {
        expect(TAB_PATHS[tab as keyof typeof TAB_PATHS]).toBe(path);
        window.history.replaceState(null, '', `${legacy}?issue=PAN-1`);
        expect(getTabFromPath()).toBe(tab);
        normalizeCurrentRoute();
        expect(`${window.location.pathname}${window.location.search}`).toBe(`${path}?issue=PAN-1`);
        expect(getTabFromPath()).toBe(tab);
      }
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it.each(['/loop', '/work/loop'])('PAN-8037: the page Loop ended, and %s leads to Home', (path) => {
    window.history.replaceState(null, '', `${path}?project=overdeck`);
    normalizeCurrentRoute();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/?project=overdeck');
    expect(getTabFromPath()).toBe('home');
    window.history.replaceState(null, '', '/');
  });

  it('Sidebar nav item affordance relocated: Sidebar -> LeftColumn + WorkspacesSection (PAN-5293)', async () => {
    // PAN-5293 deleted components/Sidebar.tsx; its nav, project rail and
    // workspace-registry rail live in the left column. The successors resolve:
    expect(typeof LeftColumn).toBe('function');
    const nav = await import('../../../src/dashboard/frontend/src/components/frame/LeftNav.js');
    expect(typeof nav.LeftNav).toBe('function');
    const workspaces = await import('../../../src/dashboard/frontend/src/components/frame/WorkspacesSection.js');
    expect(typeof workspaces.WorkspacesSection).toBe('function');
    const rows = await import('../../../src/dashboard/frontend/src/components/frame/workspaceRows.js');
    expect(typeof rows.sortWorkspaces).toBe('function');
  });

  it('command palette (Cmd-K) affordance resolves', async () => {
    const mod = await import('../../../src/dashboard/frontend/src/components/CommandPalette.js');
    expect(typeof mod.CommandPalette).toBe('function');
  });

  it('kanban action affordance resolves', async () => {
    const mod = await import('../../../src/dashboard/frontend/src/components/KanbanBoard.js');
    expect(typeof mod.KanbanBoard).toBe('function');
  });

  it('vBRIEF viewer affordance resolves (kanban card + drawer entry points)', async () => {
    const viewer = await import('../../../src/dashboard/frontend/src/components/xbrief/IssuePlanPanel.js');
    expect(typeof viewer.IssuePlanPanel).toBe('function');
    const drawer = await import('../../../src/dashboard/frontend/src/components/drawer/DrawerSecondaryPanels.js');
    expect(typeof drawer.DrawerPlanPanel).toBe('function');
  });

  it('vBRIEF affordance relocated: historical InspectorPanel -> DrawerPlanPanel/XBriefViewer (predates PAN-1990)', () => {
    // See docs/audits/pan-1990-surface-inventory.md §3 — InspectorPanel was
    // already removed before PAN-1990 (docs/COMMAND-DECK-RESTORATION.md).
    // This row exists so the historical affordance is accounted for rather
    // than silently dropped from the inventory.
    const relocated = 'components/drawer/DrawerSecondaryPanels.tsx (DrawerPlanPanel) + components/xbrief/IssuePlanPanel.tsx';
    expect(relocated.length).toBeGreaterThan(0);
  });

  it('conversations panel entry points resolve', async () => {
    const list = await import('../../../src/dashboard/frontend/src/components/CommandDeck/ConversationList.js');
    expect(typeof list.ConversationList).toBe('function');
    // PAN-7177: every reader of the list shares this one fetch.
    const read = await import('../../../src/dashboard/frontend/src/lib/conversationListFetch.js');
    expect(typeof read.fetchConversations).toBe('function');
    expect(typeof ConversationPanel).toBe('function');
  });

  it('cost view affordance relocated: Costs page -> Usage page (PAN-6056)', async () => {
    // PAN-6056 deleted components/CostsPage.tsx; the Usage page's Cost view is its
    // successor and the old path redirects there (docs/THE-CUT.md rows).
    const mod = await import('../../../src/dashboard/frontend/src/components/usage/UsagePage.js');
    expect(typeof mod.UsagePage).toBe('function');
    const routes = await import('../../../src/dashboard/frontend/src/App/routes.js');
    expect(routes.TAB_PATHS.usage).toBe('/usage');
    expect(routes.LEGACY_REDIRECTS['/costs']).toBe('/usage?metric=cost');
  });

  it('terminal access path affordance resolves', async () => {
    const xterm = await import('../../../src/dashboard/frontend/src/components/XTerminal.js');
    expect(typeof xterm.XTerminal).toBe('function');
    const panel = await import('../../../src/dashboard/frontend/src/components/TerminalPanel.js');
    expect(typeof panel.TerminalPanel).toBe('function');
  });

  it('PAN-1990 additive surfaces resolve (WorkspaceView route + workspace-registry route)', async () => {
    const view = await import('../../../src/dashboard/frontend/src/components/workspace/WorkspaceView.js');
    expect(typeof view.WorkspaceView).toBe('function');
    const routes = await import('../../../src/dashboard/frontend/src/App/routes.js');
    expect(typeof routes.getWorkspaceRouteFromPath).toBe('function');
  });
});
