/**
 * Local team links at `${OVERDECK_HOME}/team-links.json` (PRD PAN-2608 D-2, "Local link door").
 *
 * A link maps a local project key to the org project it shares: `{ v: 1, links: { <projectKey>: TeamLink } }`.
 * A project without a link is a local project and behaves exactly as before. The file is the opt-in record only:
 * membership itself lives in the overdeck.ai account service and is never cached here (FR-4).
 *
 * Written atomically (temp file in the same directory, then rename) with mode 0600, like `../account/store.ts`.
 * A corrupt or unreadable file is never silently replaced: reading it throws an Error naming the path, and every
 * write reads first, so a write refuses too. Writes in one process are serialized so two edits cannot drop each
 * other's link.
 *
 * Imports only Node built-ins and `../paths.js`.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getOverdeckHome } from '../paths.js';

export const TEAM_LINKS_FILENAME = 'team-links.json';

export interface TeamLink {
  orgId: string;
  projectId: string;
  /** ISO 8601 time the link was written. */
  linkedAt: string;
}

interface TeamLinksFile {
  v: 1;
  links: Record<string, TeamLink>;
}

/** Absolute path of the links file under the current OVERDECK_HOME. */
export function teamLinksPath(): string {
  return join(getOverdeckHome(), TEAM_LINKS_FILENAME);
}

function isTeamLink(value: unknown): value is TeamLink {
  if (typeof value !== 'object' || value === null) return false;
  const link = value as Record<string, unknown>;
  return typeof link.orgId === 'string' && link.orgId !== '' && typeof link.projectId === 'string' && link.projectId !== '' && typeof link.linkedAt === 'string';
}

function isTeamLinksFile(value: unknown): value is TeamLinksFile {
  if (typeof value !== 'object' || value === null) return false;
  const file = value as Record<string, unknown>;
  if (file.v !== 1 || typeof file.links !== 'object' || file.links === null || Array.isArray(file.links)) return false;
  return Object.values(file.links).every(isTeamLink);
}

/** Every link by project key; `{}` when the file does not exist. Throws an Error naming the path when it is corrupt. */
export async function readTeamLinks(): Promise<Record<string, TeamLink>> {
  const path = teamLinksPath();
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
  }
  if (!isTeamLinksFile(parsed)) throw new Error(`Cannot read ${path}: unexpected shape`);
  return { ...parsed.links };
}

async function writeTeamLinks(links: Record<string, TeamLink>): Promise<void> {
  const home = getOverdeckHome();
  const temp = join(home, `${TEAM_LINKS_FILENAME}.${randomUUID()}.tmp`);
  const file: TeamLinksFile = { v: 1, links };
  await mkdir(home, { recursive: true });
  try {
    await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, teamLinksPath());
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

let writes: Promise<unknown> = Promise.resolve();

/** Runs one read-modify-write after every earlier one in this process has settled. */
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const next = writes.then(task, task);
  writes = next.catch(() => undefined);
  return next;
}

/** Writes (or replaces) the link of one project. */
export function setTeamLink(projectKey: string, link: TeamLink): Promise<void> {
  return serialized(async () => {
    const links = await readTeamLinks();
    links[projectKey] = { orgId: link.orgId, projectId: link.projectId, linkedAt: link.linkedAt };
    await writeTeamLinks(links);
  });
}

/** Removes the link of one project. Returns false when it had none. Never touches any project data. */
export function removeTeamLink(projectKey: string): Promise<boolean> {
  return serialized(async () => {
    const links = await readTeamLinks();
    if (!Object.hasOwn(links, projectKey)) return false;
    delete links[projectKey];
    await writeTeamLinks(links);
    return true;
  });
}
