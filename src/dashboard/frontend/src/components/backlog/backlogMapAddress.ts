/**
 * The addresses of the Backlog page. PAN-8032: the full map has one, `/backlog?project=<key>&map=<ID>`, so "Show on
 * the map" in an issue can open it and a reload keeps it. PAN-8038: the page has three parts, each with an address:
 * What starts next `/backlog`, Forecast `/backlog?view=forecast` and Order books `/backlog/orders`.
 */
import { capture, capturePageview } from '../../lib/telemetry';
import { useDashboardStore } from '../../lib/store';
import { ORDER_BOOKS_PATH } from '../orders/projectScope';

export type BacklogPart = 'list' | 'forecast' | 'orders';

/** The part of `/backlog` that the address names. */
export function readBacklogView(): 'list' | 'forecast' {
  return new URLSearchParams(window.location.search).get('view') === 'forecast' ? 'forecast' : 'list';
}

/** Takes the Forecast out of the current address, without a new entry in the history. */
export function clearBacklogViewParam(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete('view');
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

/** The drawer first: closing it writes the address of the page under it. */
function closeDrawer(): void {
  const { drawer, closeIssue } = useDashboardStore.getState();
  if (drawer.issueId) closeIssue();
}

/** Adds an entry to the history and lets the app and the page read the new address. */
function go(tab: 'backlog' | 'orders', address: string): void {
  window.history.pushState({ tab }, '', address);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** The part that the address names. Under an open issue drawer it can be the address of the issue, which names none. */
function partOfAddress(): BacklogPart {
  return window.location.pathname === ORDER_BOOKS_PATH ? 'orders' : readBacklogView();
}

/**
 * Opens a part of Backlog. The new address carries the project and nothing else: `all`, `book` and `map` belong to one
 * part. A press on the open part does nothing, except on List over the full map, which it closes. The head of a page
 * names its own part as `open`.
 */
export function openBacklogPart(part: BacklogPart, project: string | null, open: BacklogPart = partOfAddress()): void {
  if (part === open && !(part === 'list' && readBacklogMapParam() !== null)) return;
  closeDrawer();
  const tab = part === 'orders' ? 'orders' : 'backlog';
  const params = new URLSearchParams({ ...(project ? { project } : {}), ...(part === 'forecast' ? { view: 'forecast' } : {}) });
  const query = params.toString();
  go(tab, `${part === 'orders' ? ORDER_BOOKS_PATH : '/backlog'}${query ? `?${query}` : ''}`);
  // A change of address by `popstate` is not counted by the app, so the tab that opens is counted here.
  if ((open === 'orders') !== (part === 'orders')) {
    capture('dashboard_tab_viewed', { tab });
    capturePageview(tab);
  }
}

/** The head that is on the page: its part, and the project another part opens with. */
let shownHead: { part: BacklogPart; project: string | null } | null = null;
/** The part whose button takes the focus after a press on a head. Its page can have to mount first. */
let focusPart: BacklogPart | null = null;

/** Called by the head while it is on the page. Returns what takes it away again. */
export function showBacklogHead(part: BacklogPart, project: string | null): () => void {
  const head = { part, project };
  shownHead = head;
  return () => { if (shownHead === head) shownHead = null; };
}

/** A press on a button of a head. Only this moves the focus, not a load or Back. */
export function pressBacklogPart(part: BacklogPart, project: string | null, open: BacklogPart): void {
  if (part !== open) focusPart = part;
  openBacklogPart(part, project, open);
}

/** Whether the button of this part takes the focus now. It does so once. */
export function takeBacklogFocus(part: BacklogPart): boolean {
  if (focusPart !== part) return false;
  focusPart = null;
  return true;
}

/**
 * The entry of the left menu, while a head is on the page: the list, with the project that the head would take along.
 * From Order books of All projects that is the project of the open book, which the address need not name.
 * Returns false where no head is, so the caller opens the page.
 */
export function openBacklogFromMenu(): boolean {
  if (!shownHead) return false;
  openBacklogPart('list', shownHead.project, shownHead.part);
  return true;
}

/** The issue that the address shows on the map, or null for the list. */
export function readBacklogMapParam(): string | null {
  return new URLSearchParams(window.location.search).get('map')?.toUpperCase() || null;
}

/** Writes or clears the map of the current address, without a new entry in the history. */
export function writeBacklogMapParam(issueId: string | null): void {
  const url = new URL(window.location.href);
  if (issueId) url.searchParams.set('map', issueId);
  else url.searchParams.delete('map');
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

/** Opens the full map around an issue on the Backlog page of its project. */
export function navigateToBacklogMap(project: string | null, issueId: string): void {
  closeDrawer();
  const params = new URLSearchParams({ ...(project ? { project } : {}), map: issueId });
  go('backlog', `/backlog?${params.toString()}`);
}
