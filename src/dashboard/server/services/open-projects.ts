/**
 * PAN-7679: which projects the visible dashboard pages name. A leaf, in memory only, like page-open.ts: a restarted
 * server knows all open projects again after the next renewal of each page (40 s).
 *
 * A page reports its projects when they change and every 40 s; `POST /api/registered-projects/personal/open` is the
 * only writer. A page that is hidden or closed names nothing, and a page that falls silent is dropped after 90 s.
 *
 * `onProjectOpened` tells when a project opens (PAN-7681).
 */
export const OPEN_PROJECT_TTL_MS = 90_000;
const MAX_PAGES = 200;

export interface OpenProject {
  key: string;
  /** When it opened, on any page, without a gap since. */
  sinceMs: number;
}

export interface OpenNote {
  /** The page's id, new for each page load. */
  page: string;
  /** Counts up for each page: a note that arrives after a later one is ignored. */
  seq: number;
  projects: readonly string[];
  /** Those of `projects` that a person used since the page's note before. */
  used?: readonly string[];
}

interface OpenPage {
  seq: number;
  notedAtMs: number;
  projects: readonly string[];
}

/** The most silent page first: each note moves its page to the end. A page that names nothing stays for its `seq`. */
const pages = new Map<string, OpenPage>();
const openSince = new Map<string, number>();
const listeners = new Set<(key: string, used: boolean) => void>();

function settle(nowMs: number): void {
  for (const [id, page] of pages) if (nowMs - page.notedAtMs >= OPEN_PROJECT_TTL_MS) pages.delete(id);
  const open = new Set([...pages.values()].flatMap((page) => page.projects));
  for (const key of openSince.keys()) if (!open.has(key)) openSince.delete(key);
  for (const key of open) if (!openSince.has(key)) openSince.set(key, nowMs);
}

/** False, and nothing changes, when a later note of the same page is already here. */
export function noteOpenProjects({ page, seq, projects, used = [] }: OpenNote, nowMs: number): boolean {
  settle(nowMs);
  const known = pages.get(page);
  if (known && seq <= known.seq) return false;
  const before = new Set(openSince.keys());
  pages.delete(page);
  if (pages.size >= MAX_PAGES) pages.delete(pages.keys().next().value!);
  pages.set(page, { seq, notedAtMs: nowMs, projects: [...projects] });
  settle(nowMs);
  for (const key of new Set(projects)) {
    if (!before.has(key)) for (const listener of listeners) listener(key, used.includes(key));
  }
  return true;
}

/** `listener` hears of each project that no page named before, not of a renewal or a second page. Returns its end. */
export function onProjectOpened(listener: (key: string, used: boolean) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The projects that any page names now, by key. */
export function listOpenProjects(nowMs: number): OpenProject[] {
  settle(nowMs);
  return [...openSince].map(([key, sinceMs]) => ({ key, sinceMs })).sort((a, b) => (a.key < b.key ? -1 : 1));
}

export function _resetOpenProjectsForTests(): void {
  pages.clear();
  openSince.clear();
  listeners.clear();
}
