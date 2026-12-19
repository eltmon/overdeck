/**
 * The rows behind the Activity page's Diagnostics view (PAN-6732 FR-12):
 * merging the live and stored rows, the text each row is searched by, and the
 * family each row is counted under.
 */

export interface ActivityEntry {
  id: string;
  timestamp: string;
  source: string;
  level: 'info' | 'warn' | 'error' | 'success';
  status?: 'accepted' | 'running' | 'completed' | 'failed';
  command?: string | null;
  message: string;
  /** A string, or an object for resource annotations (PAN-6483). */
  details?: string | Record<string, unknown> | null;
  output?: string | null;
  issueId?: string | null;
  category?: string | null;
  link?: string | null;
  triggeringEvent?: string | null;
}

export interface TtsEntry {
  id: string;
  timestamp: string;
  utterance: string;
  priority?: number | null;
  issueId?: string | null;
}

/** Rows that say the same thing about different issues or amounts. */
export interface ActivityFamily {
  key: string;
  label: string;
  source: string;
}

export interface ActivityFamilyCount extends ActivityFamily {
  count: number;
}

/** An entry with what filtering reads, computed once per merge instead of per keystroke. */
export interface ActivityLogRow {
  id: string;
  entry: ActivityEntry;
  at: number;
  family: ActivityFamily;
  searchText: string;
}

const HOUR_MS = 60 * 60 * 1000;
const MAX_LABEL = 80;

/**
 * The details of an activity entry as text (PAN-6483): a string as is, an
 * object (resource annotations) as indented JSON, nothing as ''.
 */
export function formatActivityDetails(details: ActivityEntry['details']): string {
  if (details === null || details === undefined) return '';
  if (typeof details === 'string') return details;
  try {
    return JSON.stringify(details, null, 2);
  } catch {
    return String(details);
  }
}

/** Infer category from source if not explicitly set */
export function inferCategory(entry: ActivityEntry): string {
  if (entry.category) return entry.category;
  const src = entry.source ?? '';
  if (src === 'git') return 'git';
  if (src === 'plan' || src === 'work' || src === 'review' || src === 'test' || src === 'ship') return 'role';
  if (src.includes('sync') || src.includes('pull')) return 'sync';
  return 'other';
}

/**
 * Merge rows from several sources by id, newest first. The newest copy of an
 * id wins, and the later source wins a tie: a producer re-emits an id when a
 * lasting condition changes, so an old REST copy must not hide the live one.
 */
export function mergeActivitiesById<T extends { id: string; timestamp: string }>(...sources: T[][]): T[] {
  const byId = new Map<string, { entry: T; at: number }>();
  for (const entries of sources) {
    for (const entry of entries ?? []) {
      const at = Date.parse(entry.timestamp) || 0;
      const held = byId.get(entry.id);
      if (!held || at >= held.at) byId.set(entry.id, { entry, at });
    }
  }
  return Array.from(byId.values()).sort((a, b) => b.at - a.at).map(({ entry }) => entry);
}

/** An issue's id with the `(<title…>)` the event store stamps after it, at the start of a message. */
function dropLeadingId(text: string): string {
  let rest = text.replace(/^#?[\w-]*\d[\w-]*/, '');
  if (rest === text) return text;
  rest = rest.trimStart();
  if (rest.startsWith('(')) {
    let depth = 0;
    let end = -1;
    for (let i = 0; i < rest.length && end === -1; i++) {
      if (rest[i] === '(') depth++;
      else if (rest[i] === ')' && --depth === 0) end = i;
    }
    // A title cut inside its own parentheses, `(Fix it (locally…)`, never balances.
    if (end === -1) end = rest.indexOf('…)') + 1;
    if (end > 0) rest = rest.slice(end + 1);
  }
  return rest.replace(/^[\s:,;—–-]+/, '');
}

/**
 * The family of a row: its source plus its message up to the first id or
 * number. A message that starts with an id ("PAN-1 planning agent starting",
 * "agent-pan-1 on PAN-1 is waiting") is read from after it, or every such row
 * of a source would share one nameless family.
 */
export function activityFamilyOf(entry: Pick<ActivityEntry, 'source' | 'message'>): ActivityFamily {
  let text = dropLeadingId(entry.message.trim().slice(0, 400));
  if (/^on #?[\w-]*\d/.test(text)) text = dropLeadingId(text.slice(3));
  const cut = text.search(/#?\b[\w-]*\d|\n/);
  const label = (cut === -1 ? text : text.slice(0, cut))
    .slice(0, MAX_LABEL)
    .replace(/[\s:;,.=/([{"'—–-]+$/, '');
  return { key: `${entry.source}\u0000${label}`, label: label || entry.source, source: entry.source };
}

export function toLogRows(entries: ActivityEntry[]): ActivityLogRow[] {
  return entries.map((entry) => ({
    id: entry.id,
    entry,
    at: Date.parse(entry.timestamp) || 0,
    family: activityFamilyOf(entry),
    searchText: [entry.issueId, entry.source, entry.level, inferCategory(entry), entry.message, entry.command, formatActivityDetails(entry.details)]
      .filter(Boolean)
      .join('\n')
      .toLowerCase(),
  }));
}

export function filterLogRows(rows: ActivityLogRow[], query: string, familyKey: string | null): ActivityLogRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle && familyKey === null) return rows;
  return rows.filter((row) => (familyKey === null || row.family.key === familyKey) && row.searchText.includes(needle));
}

/** How many rows of each family arrived in the hour before `now`, largest first. */
export function countRecentFamilies(rows: ActivityLogRow[], now: number): ActivityFamilyCount[] {
  const counts = new Map<string, ActivityFamilyCount>();
  for (const row of rows) {
    if (row.at < now - HOUR_MS) continue;
    const held = counts.get(row.family.key);
    if (held) held.count++;
    else counts.set(row.family.key, { ...row.family, count: 1 });
  }
  return Array.from(counts.values()).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}
