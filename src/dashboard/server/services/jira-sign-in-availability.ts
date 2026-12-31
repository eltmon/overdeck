/**
 * Whether overdeck.ai offers the Jira sign-in now (PAN-6924 D-1).
 *
 * overdeck.ai can run without the Atlassian app, or pause it, so the line and Settings offer the
 * sign-in only while the directory's `/healthz` says `jira: true` (PAN-8217). `current` answers at once with the last known
 * value and refreshes in the background, so a slow directory never delays the integrations panel:
 *
 * - `available` (`jira === true`) and `unavailable` (any other valid answer) hold for 10 minutes;
 * - `unknown` (no answer yet, or a failed request) holds for one minute;
 * - a signed-out machine is always `unknown` and sends no request, because such a machine opens no
 *   connection to overdeck.ai (configuration/remote-access.mdx).
 *
 * `fresh` waits for an answer instead, and `noteNotOffered` records a refused sign-in, which is newer
 * than the last `/healthz`. A changed value wakes `trackerStatus`, so the line changes at once.
 */
import { directoryHealthDeps, readDirectoryHealth, type DirectoryHealthDeps } from './directory-health.js';
import { wakePageStatus } from './page-status-wake.js';

export { HEALTH_TIMEOUT_MS } from './directory-health.js';

export type JiraSignInAvailability = 'available' | 'unavailable' | 'unknown';

export const KNOWN_TTL_MS = 600_000;
export const UNKNOWN_TTL_MS = 60_000;

export interface JiraSignInAvailabilityDeps extends DirectoryHealthDeps {
  now(): number;
}

export class JiraSignInAvailabilityCheck {
  private value: JiraSignInAvailability = 'unknown';
  private expiresAt = 0;
  private refreshing: Promise<void> | null = null;
  private refusals = 0;

  constructor(private readonly deps: JiraSignInAvailabilityDeps) {}

  current(signedIn: boolean): JiraSignInAvailability {
    if (!signedIn) return 'unknown';
    if (!this.refreshing && this.deps.now() >= this.expiresAt) this.refreshing = this.refresh();
    return this.value;
  }

  /** Joins a running read, or reads again when nothing is known or the value is due. */
  async fresh(signedIn: boolean): Promise<JiraSignInAvailability> {
    if (!signedIn) return 'unknown';
    if (!this.refreshing && (this.value === 'unknown' || this.deps.now() >= this.expiresAt)) this.refreshing = this.refresh();
    await this.refreshing;
    return this.value;
  }

  /** overdeck.ai has just refused a sign-in; the answer of a read that began earlier does not count. */
  noteNotOffered(): void {
    this.refusals += 1;
    this.set('unavailable');
  }

  private async refresh(): Promise<void> {
    const { refusals } = this;
    const value = await this.read();
    this.refreshing = null;
    if (refusals === this.refusals) this.set(value);
  }

  private set(value: JiraSignInAvailability): void {
    const changed = value !== this.value;
    this.value = value;
    this.expiresAt = this.deps.now() + (value === 'unknown' ? UNKNOWN_TTL_MS : KNOWN_TTL_MS);
    if (changed) wakePageStatus('trackerStatus');
  }

  /** Resolves when no read is under way. */
  async settled(): Promise<void> {
    await this.refreshing;
  }

  private async read(): Promise<JiraSignInAvailability> {
    const health = await readDirectoryHealth(this.deps);
    if (health === null) return 'unknown';
    return health['jira'] === true ? 'available' : 'unavailable';
  }
}

const create = (): JiraSignInAvailabilityCheck =>
  new JiraSignInAvailabilityCheck({ ...directoryHealthDeps, now: Date.now });
let shared = create();

/** The last known value for this process; starts a background refresh when it is due. */
export function jiraSignInAvailability(signedIn: boolean): JiraSignInAvailability {
  return shared.current(signedIn);
}

/** The value after a read that is under way or, when nothing is known, after a new one. */
export function freshJiraSignInAvailability(signedIn: boolean): Promise<JiraSignInAvailability> {
  return shared.fresh(signedIn);
}

/** overdeck.ai refused to start a Jira sign-in because it has none, so the last known value was old. */
export function noteJiraSignInNotOffered(): void {
  shared.noteNotOffered();
}

/** Forgets the process's value, and waits for its read so that it cannot reach the next test's `fetch`. Tests only. */
export async function resetJiraSignInAvailabilityForTests(): Promise<void> {
  const before = shared;
  shared = create();
  await before.settled();
}
