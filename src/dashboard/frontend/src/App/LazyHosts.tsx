// PAN-6444: lazy() wrappers for the standalone popout routes App.tsx returns
// early for, so their chunks (and the chat-sharing stack they pull in) load
// only on the window that actually hits one of these routes; and for the
// App.tsx overlays that mount only while open, so their chunks load only
// once an operator actually opens them.
import { lazy, Suspense } from 'react';
import { useDashboardStore } from '../lib/store';

export const SharedConversationRoute = lazy(() =>
  import('../components/chat/sharing/SharedConversationView').then((m) => ({ default: m.SharedConversationRoute })),
);

export const StandaloneTerminalRoute = lazy(() =>
  import('./StandaloneRoutes').then((m) => ({ default: m.StandaloneTerminalRoute })),
);

export const StandaloneConversationPopoutRoute = lazy(() =>
  import('./StandaloneRoutes').then((m) => ({ default: m.StandaloneConversationPopoutRoute })),
);

export const StandaloneDiffPopoutRoute = lazy(() =>
  import('./StandaloneRoutes').then((m) => ({ default: m.StandaloneDiffPopoutRoute })),
);

export const StandaloneFlywheelPopoutRoute = lazy(() =>
  import('./StandaloneRoutes').then((m) => ({ default: m.StandaloneFlywheelPopoutRoute })),
);

export const StandalonePaneRoute = lazy(() =>
  import('./StandalonePaneRoute').then((m) => ({ default: m.StandalonePaneRoute })),
);

export const SearchModal = lazy(() =>
  import('../components/search/SearchModal').then((m) => ({ default: m.SearchModal })),
);

const importCommandPalette = () => import('../components/CommandPalette');

export const CommandPalette = lazy(() =>
  importCommandPalette().then((m) => ({ default: m.CommandPalette })),
);

/**
 * PAN-7374: fetch the palette's code when the browser is idle, so the first
 * Ctrl+K needs no request. A tab older than a deploy would otherwise ask for a
 * chunk that is gone, reload, and drop the rest of the typing into the Home
 * composer. Without `requestIdleCallback` (Safari) it does nothing. Returns the
 * cancel function.
 */
export function preloadCommandPalette(): () => void {
  if (typeof requestIdleCallback !== 'function') return () => {};
  const handle = requestIdleCallback(() => { void importCommandPalette().catch(() => {}); }, { timeout: 10_000 });
  return () => cancelIdleCallback(handle);
}

export const UpdateDialog = lazy(() =>
  import('../components/UpdateDialog').then((m) => ({ default: m.UpdateDialog })),
);

export const ShortcutsSheet = lazy(() =>
  import('../lib/shortcuts/ShortcutsSheet').then((m) => ({ default: m.ShortcutsSheet })),
);

const importIssueDrawer = () => import('../components/drawer/IssueDrawer');

export const IssueDrawer = lazy(() =>
  importIssueDrawer().then((m) => ({ default: m.IssueDrawer })),
);

/** PAN-8168: fetch the drawer's code while the address of an issue waits, because the drawer may be what opens. */
export function preloadIssueDrawer(): void {
  void importIssueDrawer().catch(() => {});
}

const TasksDialog = lazy(() =>
  import('../components/TasksDialog').then((m) => ({ default: m.TasksDialog })),
);

const PrdViewer = lazy(() =>
  import('../components/PrdViewer').then((m) => ({ default: m.PrdViewer })),
);

// Import the concrete module, not the './xbrief' barrel — the barrel re-exports
// the rest of the xbrief viewer stack, which would pull it into this chunk too.
const XBriefFullscreen = lazy(() =>
  import('../components/xbrief/XBriefFullscreen').then((m) => ({ default: m.XBriefFullscreen })),
);

export function TasksViewerHost() {
  const issueId = useDashboardStore((state) => state.tasksViewerIssueId);
  const closeTasksViewer = useDashboardStore((state) => state.closeTasksViewer);
  if (!issueId) return null;
  return <Suspense fallback={null}><TasksDialog issueId={issueId} isOpen onClose={closeTasksViewer} /></Suspense>;
}

export function PrdViewerHost() {
  const issueId = useDashboardStore((state) => state.prdViewerIssueId);
  const closePrdViewer = useDashboardStore((state) => state.closePrdViewer);
  if (!issueId) return null;
  return <Suspense fallback={null}><PrdViewer issueId={issueId} onClose={closePrdViewer} /></Suspense>;
}

export function XBriefViewerHost() {
  const issueId = useDashboardStore((state) => state.xbriefViewerIssueId);
  if (!issueId) return null;
  return <Suspense fallback={null}><XBriefFullscreen /></Suspense>;
}
