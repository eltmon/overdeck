/**
 * The pane window (/popout/pane?deck=<deckKey>&pane=<paneId>, PAN-6387): one
 * dashboard tab in its own OS window, with no other dashboard chrome.
 *
 * The window keeps a private copy of the tab in the popout deck
 * `popout:<paneId>`, with the same pane id, seeded verbatim from the
 * dashboard's stored deck (D2). Every pane component then works unchanged,
 * and the window never writes the dashboard's `pan-panes:<deckKey>` (NFR-2).
 * Changes of the copy go to the dashboard on the pane-window link (D5); opens
 * the window cannot show are forwarded there too (D9), except a Markdown file,
 * which opens over this window (PAN-7869). The window holds the
 * lock `overdeck.pane-window:<deckKey>:<paneId>` for its lifetime, which is how
 * the dashboard knows the tab is detached (D4, D8).
 *
 * With ?plan=<target> the window shows a plan that is no dashboard tab (PAN-7200):
 * no deck, no lock and no link.
 *
 * PaneWindowInbox must never render here: it would load dashboard decks into
 * this window's store and persist them (NFR-2).
 */
import { lazy, Suspense, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { EventRouter } from '../components/EventRouter';
import { NewBuildBanner } from '../components/NewBuildBanner';
import { readPreviewScrollRatio, setPendingPreviewScroll } from '../components/explorer/code/preview-scroll';
import { BrowserFloatingPlayer } from '../components/Stage/BrowserFloatingPlayer';
import { renderPane } from '../components/Stage/renderPane';
import { StageDeckProvider, type StageDeckContextValue } from '../components/Stage/StageDeckContext';
import type { StageContext } from '../components/Stage/types';
import { getPaneWindowLink, type PaneWindowLink } from '../components/Stage/paneWindows/link';
import { paneSpecOf, paneWindowLock, popoutDeckKey } from '../components/Stage/paneWindows/messages';
import { codePaneDraftKey, paneHasUnsavedText, stashCodePaneViewState, unsavedPaneMessage } from '../components/Stage/paneWindows/openPaneWindow';
import { adoptedStashId, takeStashedViewState } from '../components/explorer/code/view-state-registry';
import { decodePaneSpec, encodePaneSpec } from '../components/Stage/paneWindows/paneUrlSpec';
import { decodeTarget } from '../components/xbrief/planWindow';
import { needsDeckData } from '../components/Stage/paneWindows/poppable';
import { useCodexAutoRetry } from '../hooks/useCodexAutoRetry';
import { useFileOverlayStore } from '../lib/fileOverlayStore';
import { useOpenClaim } from '../lib/openProjects';
import { flushPanesPersistence, readStoredPane, usePanesStore, type WorkspacePane } from '../lib/panesStore';

// Home, issue and pipeline agent tabs need the deck's data (PAN-6404); other pane windows never load it.
const PaneWindowDeckBody = lazy(() =>
  import('../components/Stage/paneWindows/PaneWindowDeckBody').then((m) => ({ default: m.PaneWindowDeckBody })),
);

const PlanWindowPage = lazy(() => import('../components/xbrief/PlanWindowPage'));

const MESSAGE_CLASS = 'flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground';

function clearPopoutStorage(popoutDeck: string): void {
  try {
    localStorage.removeItem(`pan-panes:${popoutDeck}`);
    localStorage.removeItem(`pan-active-pane:${popoutDeck}`);
  } catch {
    /* storage unavailable: nothing to clear */
  }
}

interface Seed {
  ok: boolean;
  /** Seeded from the URL's ?spec= because the dashboard's deck does not hold the tab (PAN-6404 D10). */
  restored: boolean;
}

/** The tab a `?spec=` value restores, as a pane with the window's pane id; undefined when not restorable (D9). */
function paneFromUrl(paneId: string, specParam: string | null): WorkspacePane | undefined {
  const spec = decodePaneSpec(specParam);
  if (!spec) return undefined;
  return { ...spec, paneId, createdAt: Date.now(), ...(spec.paneType === 'home' ? { isPermanent: true } : {}) };
}

/**
 * Seed the popout deck from the dashboard's stored deck (D2), or from the URL's
 * spec when the store does not hold the tab, e.g. after the desktop app moved to
 * a new origin (PAN-6404 D9). `ok` is false when neither gives a tab.
 */
function seedPopoutDeck(deckKey: string, paneId: string, specParam: string | null): Seed {
  const popoutDeck = popoutDeckKey(paneId);
  adoptedOnReturn = false;
  awaitingAdoption = false;
  // D2: a crashed pane window may have left its copy; always start from the dashboard's spec.
  clearPopoutStorage(popoutDeck);
  const stored = readStoredPane(deckKey, paneId);
  const origin = stored ?? paneFromUrl(paneId, specParam);
  if (!origin) return { ok: false, restored: false };
  // A Home tab is the deck's Home itself (PAN-6404); any other tab gets a Home beside it.
  const home: WorkspacePane = { paneId: `${paneId}-home`, paneType: 'home', label: 'Home', createdAt: origin.createdAt, isPermanent: true };
  const panes = origin.paneType === 'home' ? [origin] : [home, origin];
  // Verbatim, same pane id, no addPane: addPane would regroup a floating browser pane.
  usePanesStore.setState((s) => ({
    panesByWorkspace: { ...s.panesByWorkspace, [popoutDeck]: panes },
    activePaneByWorkspace: { ...s.activePaneByWorkspace, [popoutDeck]: paneId },
  }));
  return { ok: true, restored: !stored };
}

/** Keep the tab in the URL, so a reload on another origin can restore it (D9). The path never changes. */
function writeSpecToUrl(pane: WorkspacePane): void {
  const encoded = encodePaneSpec(paneSpecOf(pane));
  if (encoded === null) return;
  const url = new URL(window.location.href);
  if (url.searchParams.get('spec') === encoded) return;
  url.searchParams.set('spec', encoded);
  window.history.replaceState(window.history.state, '', url);
}

const holdsByLink = new WeakMap<PaneWindowLink, Map<string, Promise<boolean>>>();

/**
 * Take the lock once per window. A held lock is never released while the
 * window lives, so a second request from this same window (React StrictMode
 * runs effects twice) would be refused and read as a duplicate window.
 */
function holdOnce(link: PaneWindowLink, name: string): Promise<boolean> {
  let holds = holdsByLink.get(link);
  if (!holds) {
    holds = new Map();
    holdsByLink.set(link, holds);
  }
  let held = holds.get(name);
  if (!held) {
    held = link.hold(name);
    holds.set(name, held);
  }
  return held;
}

function localPane(popoutDeck: string, paneId: string): WorkspacePane | undefined {
  return usePanesStore.getState().panesByWorkspace[popoutDeck]?.find((p) => p.paneId === paneId);
}

/** Set when Return to dashboard adopted the tab: pagehide then has nothing to stash under the old pane id. */
let adoptedOnReturn = false;
/** Set while a restored window waits for the dashboard's confirmation, so a second click posts nothing. */
let awaitingAdoption = false;
/** How long a restored window waits for the dashboard to confirm it adopted the tab. */
export const ADOPT_CONFIRM_MS = 3000;

/**
 * Close the window unless the pane holds unsaved text (D19). `adoptAs`: the tab
 * is in no deck (a window restored from its URL), so the dashboard adds it first
 * (PAN-6404 D10), and the window closes only once the dashboard confirms it. With
 * no dashboard open, the window stays and says so.
 */
function returnToDashboard(popoutDeck: string, paneId: string, adoptAs?: { deckKey: string }): void {
  const local = localPane(popoutDeck, paneId);
  if (local && paneHasUnsavedText(local)) {
    toast.error(unsavedPaneMessage(local, 'returning it to the dashboard'));
    return;
  }
  if (!adoptAs || !local) {
    window.close();
    return;
  }
  if (awaitingAdoption) return;
  awaitingAdoption = true;
  const { deckKey } = adoptAs;
  const link = getPaneWindowLink();
  // The adopted tab gets a new pane id, so its cursor and scroll travel under the file's key.
  stashCodePaneViewState(local, true);
  let unsubscribe = () => {};
  const timer = setTimeout(() => {
    awaitingAdoption = false;
    unsubscribe();
    const key = codePaneDraftKey(local);
    if (key) takeStashedViewState(adoptedStashId(key));
    toast.error('The dashboard is not open. Open it, then click Return to dashboard again.');
  }, ADOPT_CONFIRM_MS);
  unsubscribe = link.subscribe((message) => {
    if (message.kind !== 'adopted' || message.deckKey !== deckKey || message.paneId !== paneId) return;
    clearTimeout(timer);
    unsubscribe();
    awaitingAdoption = false;
    adoptedOnReturn = true;
    window.close();
  });
  link.post({ kind: 'return-adopt', deckKey, paneId, spec: paneSpecOf(local) });
}

/** The main heading of a window whose tab, and so whose name, is unknown. */
const NO_LABEL = 'Dashboard tab';

export function StandalonePaneRoute() {
  useCodexAutoRetry();
  const params = new URLSearchParams(window.location.search);
  if (params.has('plan')) {
    return (
      <Suspense fallback={null}>
        <PlanWindowPage target={decodeTarget(params.get('plan'))} />
      </Suspense>
    );
  }
  const deckKey = params.get('deck');
  const paneId = params.get('pane');
  if (!deckKey || !paneId) {
    return (
      <main className="flex h-screen flex-col overflow-hidden bg-background">
        <h1 className="sr-only">{NO_LABEL}</h1>
        <div className={MESSAGE_CLASS}>Missing tab.</div>
      </main>
    );
  }
  return <PaneWindow deckKey={deckKey} paneId={paneId} scroll={params.get('scroll')} spec={params.get('spec')} />;
}

function PaneWindow({ deckKey, paneId, scroll, spec }: { deckKey: string; paneId: string; scroll: string | null; spec: string | null }) {
  const popoutDeck = popoutDeckKey(paneId);
  const [{ ok: seeded, restored }] = useState(() => {
    const seed = seedPopoutDeck(deckKey, paneId, spec);
    const ratio = scroll === null ? Number.NaN : Number(scroll);
    if (seed.ok && Number.isFinite(ratio)) setPendingPreviewScroll(paneId, ratio);
    return seed;
  });
  const [duplicate, setDuplicate] = useState(false);
  // The pane mounts only once this window holds the lock: a duplicate window
  // must not start the pane (a Browser pane would open a server tab).
  const [owned, setOwned] = useState(false);
  const local = usePanesStore((s) => s.panesByWorkspace[popoutDeck]?.find((p) => p.paneId === paneId));
  const link = getPaneWindowLink();

  useEffect(() => {
    if (!seeded) return;
    const link = getPaneWindowLink();
    let disposed = false;
    // Only the window that holds the lock speaks for the tab (D8).
    let owner = false;
    void holdOnce(link, paneWindowLock(deckKey, paneId)).then((ok) => {
      if (disposed) return;
      if (!ok) {
        setDuplicate(true);
        return;
      }
      owner = true;
      setOwned(true);
      link.post({ kind: 'hello', deckKey, paneId });
    });

    const unsubscribe = link.subscribe((message) => {
      if (owner && message.kind === 'dock' && message.deckKey === deckKey && message.paneId === paneId) {
        returnToDashboard(popoutDeck, paneId);
      }
    });

    // D19: unsaved text asks before the OS window closes.
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      const current = localPane(popoutDeck, paneId);
      if (current && paneHasUnsavedText(current)) event.preventDefault();
    };

    const seededPane = localPane(popoutDeck, paneId);
    if (seededPane) writeSpecToUrl(seededPane);
    let lastSent = seededPane ? JSON.stringify(paneSpecOf(seededPane)) : '';
    let closed = false;
    const unsubscribeStore = usePanesStore.subscribe((state) => {
      if (!owner || closed) return;
      const panes = state.panesByWorkspace[popoutDeck] ?? [];
      const current = panes.find((p) => p.paneId === paneId);
      if (!current) {
        closed = true;
        link.post({ kind: 'closed', deckKey, paneId });
        window.close();
        return;
      }
      const spec = paneSpecOf(current);
      const json = JSON.stringify(spec);
      if (json !== lastSent) {
        lastSent = json;
        link.post({ kind: 'spec', deckKey, paneId, spec });
        writeSpecToUrl(current);
      }
      // A pane a component added: the dashboard opens it; this window shows one pane (D9).
      const extras = panes.filter((p) => p.paneId !== paneId && p.paneType !== 'home');
      if (extras.length === 0) return;
      for (const extra of extras) link.post({ kind: 'adopt', deckKey, spec: paneSpecOf(extra) });
      const extraIds = new Set(extras.map((p) => p.paneId));
      // Not closePane: that would close a browser pane's server tabs.
      usePanesStore.setState((s) => ({
        panesByWorkspace: {
          ...s.panesByWorkspace,
          [popoutDeck]: (s.panesByWorkspace[popoutDeck] ?? []).filter((p) => !extraIds.has(p.paneId)),
        },
        activePaneByWorkspace: { ...s.activePaneByWorkspace, [popoutDeck]: paneId },
      }));
    });

    const onPageHide = () => {
      if (!owner) return;
      // PAN-6404 D11: the dashboard's code pane, mounting again, restores this window's cursor and scroll.
      const current = localPane(popoutDeck, paneId);
      if (current && !adoptedOnReturn) stashCodePaneViewState(current);
      link.post({ kind: 'bye', deckKey, paneId, previewScroll: readPreviewScrollRatio(document) });
      flushPanesPersistence();
      clearPopoutStorage(popoutDeck);
    };

    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      disposed = true;
      unsubscribe();
      unsubscribeStore();
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [deckKey, paneId, popoutDeck, seeded]);

  const noTab = !seeded || duplicate || !local;
  useOpenClaim(noTab ? null : { deck: deckKey });

  const label = local?.label;
  useEffect(() => {
    if (label) document.title = `${label} — Overdeck`;
  }, [label]);

  if (noTab) {
    return (
      <main className="flex h-screen flex-col overflow-hidden bg-background">
        <h1 className="sr-only">{label ?? NO_LABEL}</h1>
        <div className={MESSAGE_CLASS}>
          {duplicate ? 'This tab is already open in another window.' : 'This tab is no longer open in the dashboard.'}
        </div>
      </main>
    );
  }

  if (!owned) {
    return (
      <main className="flex h-screen flex-col overflow-hidden bg-background" data-testid="pane-window-pending">
        <h1 className="sr-only">{local.label}</h1>
      </main>
    );
  }

  const ctx: StageContext = {
    workspaceId: popoutDeck,
    openPane: (spec) => {
      usePanesStore.getState().addPane(popoutDeck, spec);
    },
  };
  const deck: StageDeckContextValue = {
    deckKey: popoutDeck,
    // Over this window: nothing is beside its one pane, and the dashboard may not be open (PAN-7869).
    openOrFocusEditorPane: (filePath, editorLabel, citeConversationName) =>
      useFileOverlayStore.getState().open({ path: filePath, label: editorLabel, citeConversationName }),
    openOrFocusAgentPane: (conversationId, agentLabel) => link.post({ kind: 'open-agent', deckKey, conversationId, label: agentLabel }),
    openBeside: (input) => {
      link.post({ kind: 'open-beside', deckKey, input });
      return '';
    },
  };

  return (
    <main className="flex h-screen flex-col overflow-hidden bg-background" data-testid="pane-window">
      <h1 className="sr-only">{local.label}</h1>
      <EventRouter />
      <NewBuildBanner />
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate text-foreground">{local.label}</span>
        <button
          type="button"
          className="rounded-md px-2 py-0.5 hover:bg-muted hover:text-foreground"
          // D14: the dashboard's deck always has its Home, so a restored Home is not adopted.
          onClick={() => returnToDashboard(popoutDeck, paneId, restored && local.paneType !== 'home' ? { deckKey } : undefined)}
        >
          Return to dashboard
        </button>
      </div>
      <StageDeckProvider value={deck}>
        <div className="relative min-h-0 flex-1">
          {needsDeckData(local) ? (
            <Suspense fallback={null}>
              <PaneWindowDeckBody pane={local} deckKey={deckKey} ctx={ctx} post={link.post} />
            </Suspense>
          ) : (
            renderPane(local, ctx)
          )}
        </div>
        <BrowserFloatingPlayer deckKey={popoutDeck} />
      </StageDeckProvider>
    </main>
  );
}
