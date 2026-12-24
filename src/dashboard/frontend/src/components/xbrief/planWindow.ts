/**
 * A plan in its own window with no dashboard tab (PAN-7200):
 * /popout/pane?plan=<target>&place=<place>. The address holds everything, so a
 * reload shows the same plan. It is untrusted input: it can only name a plan
 * and a place, and the server still decides which files it reads.
 */
import { toast } from 'sonner';
import type { PlanPlace } from './document/DocumentViewer.jsx';
import type { XBriefDocument } from './types';

/** `file`: an absolute path. `issue`: that issue's plan with live statuses, or a copy to edit and export. */
export type PlanTarget = { file: string } | { issue: string; view: 'live' | 'copy' };

export const PLAN_WINDOW_FEATURES = 'popup=yes,width=1440,height=920';
export const WINDOW_BLOCKED_MESSAGE = 'The browser blocked the new window. Allow pop-ups for this site, then try again.';

/** The dependency map, at the plan's first item. */
export const MAP_PLACE: PlanPlace = { page: 'map', path: ['plan', 'items', '0'], zoom: 'fit' };

const PAGES = ['plan', 'decisions', 'map', 'item'];
const MAX_FILE_LENGTH = 4096;
const MAX_PATH_PARTS = 21;

function parseObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** `plan`, then pairs of a list name and an index. Only the first list must be `items`. */
function isItemPath(path: unknown): path is string[] {
  if (!Array.isArray(path) || path.length < 3 || path.length > MAX_PATH_PARTS || path.length % 2 === 0) return false;
  return path.every((part, i) => {
    if (typeof part !== 'string') return false;
    if (i === 0) return part === 'plan';
    if (i % 2 === 0) return /^\d+$/.test(part);
    return part === 'items' || (i > 1 && part === 'subItems');
  });
}

export function encodePlace(place: PlanPlace): string {
  return JSON.stringify({ page: place.page, path: place.path, zoom: place.zoom });
}

export function decodePlace(raw: string | null): PlanPlace | undefined {
  const value = parseObject(raw);
  if (!value || !PAGES.includes(value.page as string) || !isItemPath(value.path)) return undefined;
  return {
    page: value.page as PlanPlace['page'],
    path: value.path,
    zoom: typeof value.zoom === 'number' && Number.isFinite(value.zoom) ? value.zoom : 'fit',
  };
}

export function decodeTarget(raw: string | null): PlanTarget | null {
  const value = parseObject(raw);
  if (!value) return null;
  const keys = Object.keys(value).sort().join();
  if (keys === 'file') {
    const { file } = value;
    const absolute = typeof file === 'string' && file.length <= MAX_FILE_LENGTH && /^(\/|[A-Za-z]:[\\/])/.test(file);
    return absolute ? { file } : null;
  }
  if (keys === 'issue,view') {
    const { issue, view } = value;
    if (typeof issue !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(issue)) return null;
    return view === 'live' || view === 'copy' ? { issue, view } : null;
  }
  return null;
}

// The plan API reports two statuses that the xBRIEF schema does not have.
const SCHEMA_STATUS: Record<string, string> = { in_progress: 'running', planned: 'pending' };

function withSchemaStatus<T>(items: T): T {
  if (!Array.isArray(items)) return items;
  return items.map((item) => {
    if (typeof item !== 'object' || item === null) return item;
    const next = { ...item, status: SCHEMA_STATUS[item.status] ?? item.status };
    if (item.items) next.items = withSchemaStatus(item.items);
    if (item.subItems) next.subItems = withSchemaStatus(item.subItems);
    return next;
  }) as T;
}

/** The plan API's document as a valid xBRIEF: only its header and plan, with the schema's statuses. */
export function livePlan(doc: XBriefDocument): XBriefDocument {
  const header = 'vBRIEFInfo' in doc ? { vBRIEFInfo: doc.vBRIEFInfo } : { xBRIEFInfo: doc.xBRIEFInfo };
  return { ...header, plan: { ...doc.plan, items: withSchemaStatus(doc.plan.items) } } as XBriefDocument;
}

/** The place in this pane window's address; undefined on any other page. */
export function windowPlace(): PlanPlace | undefined {
  if (window.location.pathname !== '/popout/pane') return undefined;
  return decodePlace(new URLSearchParams(window.location.search).get('place'));
}

/** Opens the window. Returns false, after a message, when `unsaved` is set or the browser blocked it. */
export function openPlanWindow(target: PlanTarget, place?: PlanPlace, unsaved?: string): boolean {
  if (unsaved) {
    toast.error(unsaved);
    return false;
  }
  const params = new URLSearchParams({ plan: JSON.stringify(target) });
  if (place) params.set('place', encodePlace(place));
  if (window.open(`/popout/pane?${params.toString()}`, '_blank', PLAN_WINDOW_FEATURES) === null) {
    toast.error(WINDOW_BLOCKED_MESSAGE);
    return false;
  }
  return true;
}
