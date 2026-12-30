/**
 * PAN-8032: the full map of the Backlog page has an address, `/backlog?project=<key>&map=<ID>`, so "Show on the map"
 * in an issue can open it and a reload keeps it.
 */
import { useDashboardStore } from '../../lib/store';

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
  // The drawer first: closing it writes the address of the page under it.
  const { drawer, closeIssue } = useDashboardStore.getState();
  if (drawer.issueId) closeIssue();
  const params = new URLSearchParams({ ...(project ? { project } : {}), map: issueId });
  window.history.pushState({ tab: 'backlog' }, '', `/backlog?${params.toString()}`);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
