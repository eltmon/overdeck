/**
 * The shared Work route model (PAN-6510). Board, List, Merge (PAN-8036), Loop, Analytics and Feedback (PAN-6522) are
 * the views of one Work destination at `/work/<view>`; they keep their Tab ids (`kanban`,
 * `pipeline`, `awaiting-merge`, `loop`, `metrics`, `feedback`). The URL is the only state: `project` (a registered project key), `q` (search text)
 * and the issue drawer's `issue`, `tab` and `agent` are the shared Work parameters every view
 * reads. The filters of Board and List (`workFilters.ts`, PAN-8035) are shared too, so they stay on a
 * change of the tab. Moving between work tabs keeps them; entering Work from elsewhere restores only
 * the last Work view's `project` and `q` (sessionStorage), never a filter or a closed drawer's issue.
 *
 * Never import `App/routes.ts` here: it imports this module. See
 * docs/DASHBOARD-ARCHITECTURE.md "Work destination routes (PAN-6510)".
 */
import { useSyncExternalStore } from 'react';

import type { Tab } from '../../components/Header';
import { isExperimentalTab } from '../experimentalFeatures';
import { NO_WORK_FILTERS, WORK_FILTER_PARAMS, readWorkFilters, writeWorkFilters, type WorkFilters, type WorkShow } from './workFilters';

export type WorkView = 'board' | 'list' | 'merge' | 'loop' | 'analytics' | 'feedback';
export type WorkTab = Extract<Tab, 'kanban' | 'pipeline' | 'awaiting-merge' | 'loop' | 'metrics' | 'feedback'>;
export const WORK_VIEWS: readonly WorkView[] = ['board', 'list', 'merge', 'loop', 'analytics', 'feedback'];
export const WORK_TAB_BY_VIEW: Record<WorkView, WorkTab> = { board: 'kanban', list: 'pipeline', merge: 'awaiting-merge', loop: 'loop', analytics: 'metrics', feedback: 'feedback' };
export const WORK_VIEW_BY_TAB: Record<WorkTab, WorkView> = { kanban: 'board', pipeline: 'list', 'awaiting-merge': 'merge', loop: 'loop', metrics: 'analytics', feedback: 'feedback' };
export const WORK_VIEW_LABELS: Record<WorkView, string> = { board: 'Board', list: 'List', merge: 'Merge', loop: 'Loop', analytics: 'Analytics', feedback: 'Feedback' };
export const LEGACY_WORK_PATHS: Record<string, WorkView> = { '/work': 'board', '/board': 'board', '/pipeline': 'list', '/awaiting-merge': 'merge', '/loop': 'loop', '/metrics': 'analytics' };
export const SHARED_WORK_PARAMS = ['project', 'q', ...WORK_FILTER_PARAMS, 'issue', 'tab', 'agent'] as const;
export const WORK_ROUTE_EVENT = 'overdeck:work-route';
export const LAST_WORK_URL_KEY = 'overdeck:last-work-url';

export interface WorkRoute { project: string | null; query: string }

const WORK_TABS = new Set<Tab>(['kanban', 'pipeline', 'awaiting-merge', 'loop', 'metrics', 'feedback']);
/** The parameters a Work URL keeps when Work is entered from outside (D-5). */
const RESTORED_WORK_PARAMS = ['project', 'q'] as const;

export function isWorkTab(tab: Tab): tab is WorkTab {
  return WORK_TABS.has(tab);
}

export function workPath(view: WorkView): string {
  return `/work/${view}`;
}

function isWorkView(value: string): value is WorkView {
  return (WORK_VIEWS as readonly string[]).includes(value);
}

/** The Work view a pathname shows: `/work/<view>` or a legacy Work path; null otherwise. */
function workViewOfPath(pathname: string): WorkView | null {
  if (Object.prototype.hasOwnProperty.call(LEGACY_WORK_PATHS, pathname)) return LEGACY_WORK_PATHS[pathname];
  const match = /^\/work\/([^/]+)$/.exec(pathname);
  return match && isWorkView(match[1]) ? match[1] : null;
}

function withQuery(path: string, params: URLSearchParams): string {
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

/** Copy only `keys` of `search` into new params, in `keys` order, dropping empty values. */
function pickParams(search: string, keys: readonly string[]): URLSearchParams {
  const source = new URLSearchParams(search);
  const picked = new URLSearchParams();
  for (const key of keys) {
    const value = source.get(key);
    if (value) picked.set(key, value);
  }
  return picked;
}

/** Legacy path → new URL (query and hash kept, ?projects= mapped per D-3); null when not legacy. */
export function normalizeLegacyWorkUrl(pathname: string, search: string, hash = ''): string | null {
  if (!Object.prototype.hasOwnProperty.call(LEGACY_WORK_PATHS, pathname)) return null;
  const params = new URLSearchParams(search);
  const projects = params.get('projects');
  if (projects !== null) {
    params.delete('projects');
    // One project carries over; several would hide work under a single-project filter, so they drop.
    const keys = projects.split(',').map((key) => key.trim()).filter(Boolean);
    if (keys.length === 1 && !params.get('project')) params.set('project', keys[0]);
  }
  return `${withQuery(workPath(LEGACY_WORK_PATHS[pathname]), params)}${hash}`;
}

/** `/work/<view>` + only the shared params of `search` (empty values dropped, the filters in their present form). */
export function workUrlFor(view: WorkView, search: string): string {
  const params = pickParams(search, SHARED_WORK_PARAMS);
  writeWorkFilters(params, readWorkFilters(search));
  return withQuery(workPath(view), params);
}

/** URL for a work tab: carries the current URL's shared params when already on /work/…; else only `project` and `q` of the last Work URL; else none (D-5). */
export function workUrlForTab(tab: WorkTab): string {
  const view = WORK_VIEW_BY_TAB[tab];
  if (typeof window !== 'undefined' && workViewOfPath(window.location.pathname) !== null) {
    return workUrlFor(view, window.location.search);
  }
  const last = lastWorkUrl();
  if (!last) return workPath(view);
  const queryStart = last.indexOf('?');
  const search = queryStart === -1 ? '' : last.slice(queryStart);
  return withQuery(workPath(view), pickParams(search, RESTORED_WORK_PARAMS));
}

/** The work tab of the last Work URL, or 'kanban'. */
export function lastWorkTab(): WorkTab {
  const last = lastWorkUrl();
  const view = last ? workViewOfPath(last.split(/[?#]/)[0]) : null;
  return view ? WORK_TAB_BY_VIEW[view] : 'kanban';
}

export function rememberWorkUrl(url: string): void {
  try {
    sessionStorage.setItem(LAST_WORK_URL_KEY, url);
  } catch {
    // Storage unavailable or full: Work entry falls back to Board with no parameters.
  }
}

export function lastWorkUrl(): string | null {
  try {
    return sessionStorage.getItem(LAST_WORK_URL_KEY);
  } catch {
    return null;
  }
}

/** Experimental tabs bounce to Home when the setting is off, except work tabs (D-7). */
export function bouncesWhenExperimentalOff(tab: Tab): boolean {
  return isExperimentalTab(tab) && !isWorkTab(tab);
}

/** Build a link into Work, e.g. from ProjectHome or a conversation (D-11); `tab` opens the issue drawer on that tab (PAN-6515), `show` chooses what Work shows (PAN-8035). */
export function workLink(view: WorkView, params: { project?: string | null; issue?: string | null; tab?: string | null; show?: WorkShow | null }): string {
  const search = new URLSearchParams();
  if (params.project) search.set('project', params.project);
  if (params.show) search.set('show', params.show);
  if (params.issue) search.set('issue', params.issue);
  if (params.tab) search.set('tab', params.tab);
  return withQuery(workPath(view), search);
}

/** replaceState the project, the query and/or the filters, drop empty values, remember the URL, dispatch WORK_ROUTE_EVENT. */
export function setWorkFilter(patch: { project?: string | null; query?: string; filters?: Partial<WorkFilters> }): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if ('project' in patch) {
    if (patch.project) url.searchParams.set('project', patch.project);
    else url.searchParams.delete('project');
  }
  if ('query' in patch) {
    if (patch.query) url.searchParams.set('q', patch.query);
    else url.searchParams.delete('q');
  }
  if (patch.filters) writeWorkFilters(url.searchParams, patch.filters);
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(window.history.state, '', next);
  if (workViewOfPath(url.pathname) !== null) rememberWorkUrl(`${url.pathname}${url.search}`);
  window.dispatchEvent(new Event(WORK_ROUTE_EVENT));
}

/** Takes the project, the search and every filter out of the address. */
export function clearWorkFilters(): void {
  setWorkFilter({ project: null, query: '', filters: NO_WORK_FILTERS });
}

function subscribeWorkRoute(onChange: () => void): () => void {
  window.addEventListener('popstate', onChange);
  window.addEventListener(WORK_ROUTE_EVENT, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(WORK_ROUTE_EVENT, onChange);
  };
}

/** A string snapshot is stable between renders; the route is parsed from it during render. */
function readWorkRouteSnapshot(): string {
  return `${window.location.pathname}${window.location.search}`;
}

/** Reads project and q from the URL; re-renders on popstate and WORK_ROUTE_EVENT (useSyncExternalStore over `pathname + search`). */
export function useWorkRoute(): WorkRoute {
  const params = new URLSearchParams(useWorkSearch());
  return { project: params.get('project') || null, query: params.get('q') ?? '' };
}

/** The search part of the Work URL (`?project=…`, or empty); re-renders like `useWorkRoute`. */
export function useWorkSearch(): string {
  const snapshot = useSyncExternalStore(subscribeWorkRoute, readWorkRouteSnapshot);
  const queryStart = snapshot.indexOf('?');
  return queryStart === -1 ? '' : snapshot.slice(queryStart);
}

/** The filters of Board and List in the address; re-renders like `useWorkRoute`. */
export function useWorkFilters(): WorkFilters {
  return readWorkFilters(useWorkSearch());
}

/** The Analytics URL of `search` without its drawer, with the keys of `patch` set, or deleted when null (PAN-7871). */
export function workHrefWith(search: string, patch: { spend?: string | null; issue?: string; tab?: string; agent?: string }): string {
  const params = pickParams(search, ['project', 'q', ...WORK_FILTER_PARAMS, 'spend']);
  for (const [key, value] of Object.entries(patch)) {
    if (value) params.set(key, value);
    else params.delete(key);
  }
  return withQuery(workPath('analytics'), params);
}

/** D-4: the trimmed, lower-cased query is a substring of any field; an empty query matches everything. */
export function matchesWorkQuery(fields: ReadonlyArray<string | null | undefined>, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => typeof field === 'string' && field.toLowerCase().includes(needle));
}
