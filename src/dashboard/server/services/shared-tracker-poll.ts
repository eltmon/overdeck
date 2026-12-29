/**
 * One tracker poll over projects of which several can read the same place (PAN-7807).
 *
 * Projects that share a Jira prefix or a Rally project have the same tickets. The place is read once,
 * through the first of them that does not rest, and each row names the home project of its ticket. A
 * ticket without a home has its prefix as the project name. A failed read, and one that all its
 * projects rest from, keeps the rows it had (PAN-7396, PAN-7684).
 */
import { extractPrefix } from '../../../lib/issue-id.js';
import { isDeliberate } from '../../../lib/network/network-call.js';
import { homeOfSharedTicket } from '../../../lib/project-tracker-type.js';
import { resolveProjectFromIssueSync, type ProjectConfig, type ResolvedProject } from '../../../lib/projects.js';
import { isProjectResting } from '../../../lib/projects/resting.js';

export interface PolledProject {
  key: string;
  config: ProjectConfig;
}

export interface TrackerPollRow {
  id?: unknown;
  identifier?: unknown;
  project?: unknown;
}

export interface TrackerPoll<Row extends TrackerPollRow> {
  source: 'jira' | 'rally';
  projects: readonly PolledProject[];
  /** Projects with the same place are read once. */
  placeOf: (project: PolledProject) => string;
  /** The rows of the last poll. */
  known: readonly Row[];
  /** Reads one place through this project and formats its rows for it. */
  read: (project: PolledProject) => Promise<Row[]>;
  onFailure: (key: string, message: string) => void;
}

function rowUnder<Row extends TrackerPollRow>(source: 'jira' | 'rally', row: Row, home: ResolvedProject | null): Row {
  const prefix = extractPrefix(String(row.identifier))!;
  const { key, name } = home ? { key: home.projectKey, name: home.projectName } : { key: prefix, name: prefix };
  return { ...row, project: { ...(row.project as object), id: `${source}-${key}`, name } };
}

/** The row under the home of its ticket, or under its prefix without one; unchanged when no projects share the prefix. */
export function rowAtSharedHome<Row extends TrackerPollRow>(source: 'jira' | 'rally', row: Row): Row {
  const home = homeOfSharedTicket(String(row.identifier));
  return home === undefined ? row : rowUnder(source, row, home);
}

/** `leftOut`: the keys of the projects whose place was not read, because they all rest. */
export async function pollTrackerPlaces<Row extends TrackerPollRow>(poll: TrackerPoll<Row>): Promise<{ rows: Row[]; failures: unknown[]; leftOut: string[] }> {
  const { source, known } = poll;
  const places = new Map<string, PolledProject[]>();
  for (const project of poll.projects) places.set(poll.placeOf(project), [...(places.get(poll.placeOf(project)) ?? []), project]);

  const prefixOf = (row: Row) => (typeof row.identifier === 'string' ? extractPrefix(row.identifier) : null);
  const failures: unknown[] = [];
  const leftOut: string[] = [];
  const perPlace = await Promise.all([...places.values()].map(async (sharers): Promise<{ rows: Row[]; kept: boolean }> => {
    /** The row under the home of its ticket; unchanged when one project has the prefix and read it. */
    const atHome = (row: Row): Row => {
      const id = String(row.identifier);
      if (sharers.length < 2 || homeOfSharedTicket(id) !== undefined) return rowAtSharedHome(source, row);
      const own = resolveProjectFromIssueSync(id);
      return own ? rowUnder(source, row, own) : row;
    };
    const keep = () => {
      const ids = new Set(sharers.map(({ key }) => `${source}-${key}`));
      const prefixes = new Set(sharers.flatMap(({ config }) => [config.issue_prefix, ...(config.issue_prefixes ?? [])]).map((prefix) => prefix?.toUpperCase()));
      const isShared = (row: Row) => homeOfSharedTicket(String(row.identifier)) !== undefined && prefixes.has(prefixOf(row) ?? undefined);
      return { rows: known.filter((row) => ids.has(String((row.project as { id?: unknown } | undefined)?.id)) || isShared(row)).map(atHome), kept: true };
    };
    const reader = isDeliberate() ? sharers[0] : sharers.find(({ key }) => !isProjectResting(key));
    if (!reader) {
      leftOut.push(...sharers.map(({ key }) => key));
      return keep();
    }
    try {
      return { rows: (await poll.read(reader)).map(atHome), kept: false };
    } catch (error) {
      poll.onFailure(reader.key, error instanceof Error ? error.message : String((error as { message?: unknown })?.message ?? error));
      failures.push(error);
      return keep();
    }
  }));

  // Two places can hold tickets of one prefix, so a kept row can also be in a fresh read: the fresh one counts.
  const idOf = (row: Row) => row.id ?? row.identifier;
  const fresh = new Set(perPlace.flatMap((place) => (place.kept ? [] : place.rows.map(idOf))));
  return { rows: perPlace.flatMap(({ rows, kept }) => (kept ? rows.filter((row) => !fresh.has(idOf(row))) : rows)), failures, leftOut };
}
