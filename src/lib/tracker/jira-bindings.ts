/**
 * Which Jira grant this machine uses for each site (PAN-6924, PRD WI-4 steps 3-4, D-8).
 *
 * `<overdeck home>/integrations/jira-sites.json` maps a canonical site origin to the grant chosen for
 * it, or to a disconnected marker, and names one default site. It holds ids only, never a token: a
 * binding alone gives no access. A site with no entry keeps the token path it has today; a marker
 * fails closed, so a disconnect never falls back to an old API token by itself.
 *
 * The primary dashboard is the only writer. It primes a memory copy at boot and mirrors each write
 * into it. Every other process reads the small file when it needs it. Writes run one at a time, each
 * from the file as it is on disk, through a temporary file and a rename with mode 0600.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getOverdeckHome } from '../paths.js';

export interface JiraSelectedBinding {
  readonly state: 'selected';
  readonly cloudId: string;
  /** The grant's opaque id on overdeck.ai. */
  readonly workspaceId: string;
  /** The overdeck.ai device this machine was signed in as when the grant was last checked. */
  readonly deviceId: string;
}

export type JiraSiteBinding = JiraSelectedBinding | { readonly state: 'disconnected' };

export interface JiraBindings {
  readonly version: 1;
  /** The site of a project that names none and has none in Settings or the environment. */
  readonly defaultSite: string | null;
  readonly sites: Readonly<Record<string, JiraSiteBinding>>;
}

/** Another change won: the site's current grant is not the one the caller saw. */
export class JiraBindingConflictError extends Error {
  constructor(site: string) {
    super(`The Jira connection for ${site} changed in the meantime; reload and try again`);
    this.name = 'JiraBindingConflictError';
  }
}

const EMPTY: JiraBindings = { version: 1, defaultSite: null, sites: {} };
const WORKSPACE_ID_RE = /^[0-9a-f]{64}$/;

export function jiraBindingsPath(): string {
  return join(getOverdeckHome(), 'integrations', 'jira-sites.json');
}

/** A site URL's origin in lower case, the key of every binding; null when it is not an http(s) URL. */
export function canonicalJiraSite(site: string): string | null {
  try {
    const url = new URL(site.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

let primed: JiraBindings | null = null;
let writes: Promise<unknown> = Promise.resolve();

/** Loads the memory copy; the primary dashboard calls it at boot. */
export async function primeJiraBindings(): Promise<void> {
  primed = await readBindings();
}

/** Drops the memory copy, so the next read is from the file. */
export function clearJiraBindingsSnapshot(): void {
  primed = null;
}

/** The current bindings: the primed copy in the primary dashboard, else a read of the small file. */
export function jiraBindingsSnapshot(): JiraBindings {
  if (primed !== null) return primed;
  let raw: string;
  try {
    raw = readFileSync(jiraBindingsPath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY;
    throw unreadable(error);
  }
  return parseBindings(raw);
}

/**
 * Makes a grant the one this machine uses for `site`. `expectedPreviousId` is the workspaceId the
 * caller saw selected there, or null for none (a disconnected marker counts as none). The first site
 * selected becomes the default when there is none.
 */
export function selectBinding(site: string, binding: Omit<JiraSelectedBinding, 'state'>, expectedPreviousId: string | null): Promise<JiraBindings> {
  const origin = requireSite(site);
  return change((current) => {
    if (selectedId(current, origin) !== expectedPreviousId) throw new JiraBindingConflictError(origin);
    const { cloudId, workspaceId, deviceId } = binding;
    return {
      version: 1,
      defaultSite: current.defaultSite ?? origin,
      sites: { ...current.sites, [origin]: { state: 'selected', cloudId, workspaceId, deviceId } },
    };
  });
}

/** Replaces the entry that uses this grant with a marker; false when no site uses it. */
export async function markDisconnected(workspaceId: string): Promise<boolean> {
  return changeEntry(workspaceId, () => ({ state: 'disconnected' }));
}

/** Records the device of a new sign-in to the same account (D-8); false when no site uses the grant. */
export async function updateBindingDevice(workspaceId: string, deviceId: string): Promise<boolean> {
  return changeEntry(workspaceId, (entry) => ({ ...entry, deviceId }));
}

/**
 * Forgets a site, selected or disconnected, so it goes back to its configured API token (D-13).
 * `expectedPreviousId` is the grant the caller saw selected there, or null for a disconnected one.
 * The default goes with it when it named this site. False when the site has no entry.
 */
export async function clearBinding(site: string, expectedPreviousId: string | null): Promise<boolean> {
  const origin = requireSite(site);
  let found = false;
  await change((current) => {
    if (selectedId(current, origin) !== expectedPreviousId) throw new JiraBindingConflictError(origin);
    if (!Object.hasOwn(current.sites, origin)) return current;
    found = true;
    const { [origin]: _cleared, ...sites } = current.sites;
    return { version: 1, defaultSite: current.defaultSite === origin ? null : current.defaultSite, sites };
  });
  return found;
}

async function changeEntry(workspaceId: string, next: (entry: JiraSelectedBinding) => JiraSiteBinding): Promise<boolean> {
  let found = false;
  await change((current) => {
    for (const [origin, entry] of Object.entries(current.sites)) {
      if (entry.state !== 'selected' || entry.workspaceId !== workspaceId) continue;
      found = true;
      return { ...current, sites: { ...current.sites, [origin]: next(entry) } };
    }
    return current;
  });
  return found;
}

/** Runs one read-modify-write after every earlier one; returning `current` itself writes nothing. */
function change(next: (current: JiraBindings) => JiraBindings): Promise<JiraBindings> {
  const result = writes.then(async () => {
    const current = await readBindings();
    const updated = next(current);
    if (updated !== current) await writeBindings(updated);
    if (primed !== null) primed = updated;
    return updated;
  });
  writes = result.catch(() => undefined);
  return result;
}

async function readBindings(): Promise<JiraBindings> {
  let raw: string;
  try {
    raw = await readFile(jiraBindingsPath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY;
    throw unreadable(error);
  }
  return parseBindings(raw);
}

async function writeBindings(bindings: JiraBindings): Promise<void> {
  const target = jiraBindingsPath();
  const temp = `${target}.${randomUUID()}.tmp`;
  await mkdir(dirname(target), { recursive: true });
  try {
    await writeFile(temp, `${JSON.stringify(bindings, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

function parseBindings(raw: string): JiraBindings {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw unreadable(error);
  }
  if (!isBindings(value)) throw unreadable(new Error('unexpected shape'));
  return value;
}

function unreadable(error: unknown): Error {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(`Cannot read ${jiraBindingsPath()}: ${reason}. Delete it, then connect Jira again under Settings → Tracker Keys.`);
}

function requireSite(site: string): string {
  const origin = canonicalJiraSite(site);
  if (origin === null) throw new Error('A Jira binding needs an http(s) site URL');
  return origin;
}

function selectedId(bindings: JiraBindings, origin: string): string | null {
  const entry = bindings.sites[origin];
  return entry?.state === 'selected' ? entry.workspaceId : null;
}

function isBindings(value: unknown): value is JiraBindings {
  if (!isRecord(value) || value['version'] !== 1 || !isRecord(value['sites'])) return false;
  const { defaultSite, sites } = value;
  if (defaultSite !== null && (typeof defaultSite !== 'string' || canonicalJiraSite(defaultSite) !== defaultSite)) return false;
  return Object.entries(sites).every(([origin, entry]) => canonicalJiraSite(origin) === origin && isEntry(entry));
}

function isEntry(value: unknown): value is JiraSiteBinding {
  if (!isRecord(value)) return false;
  if (value['state'] === 'disconnected') return true;
  return value['state'] === 'selected'
    && typeof value['cloudId'] === 'string' && value['cloudId'] !== ''
    && typeof value['workspaceId'] === 'string' && WORKSPACE_ID_RE.test(value['workspaceId'])
    && typeof value['deviceId'] === 'string' && value['deviceId'] !== '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
