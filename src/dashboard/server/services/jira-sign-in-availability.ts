/**
 * Whether overdeck.ai offers the Jira sign-in yet (PAN-6924 D-1).
 *
 * This code can reach users before the Atlassian app is registered, so Settings keeps the token rows
 * until the directory's `/healthz` says `jira: true`. `current` answers at once with the last known
 * value and refreshes in the background, so a slow directory never delays the integrations panel:
 *
 * - `available` (`jira === true`) and `unavailable` (any other valid answer) hold for 10 minutes;
 * - `unknown` (no answer yet, or a failed request) holds for one minute;
 * - a signed-out machine is always `unknown` and sends no request, because such a machine opens no
 *   connection to overdeck.ai (configuration/remote-access.mdx).
 */
import { readDirectoryUrl } from '../../../lib/anywhere/directory-config.js';

export type JiraSignInAvailability = 'available' | 'unavailable' | 'unknown';

export const HEALTH_TIMEOUT_MS = 5_000;
export const KNOWN_TTL_MS = 600_000;
export const UNKNOWN_TTL_MS = 60_000;

export interface JiraSignInAvailabilityDeps {
  directoryUrl: typeof readDirectoryUrl;
  readonly fetch: typeof fetch;
  now(): number;
}

export class JiraSignInAvailabilityCheck {
  private value: JiraSignInAvailability = 'unknown';
  private expiresAt = 0;
  private refreshing = false;

  constructor(private readonly deps: JiraSignInAvailabilityDeps) {}

  current(signedIn: boolean): JiraSignInAvailability {
    if (!signedIn) return 'unknown';
    if (!this.refreshing && this.deps.now() >= this.expiresAt) void this.refresh();
    return this.value;
  }

  private async refresh(): Promise<void> {
    this.refreshing = true;
    this.value = await this.read();
    this.expiresAt = this.deps.now() + (this.value === 'unknown' ? UNKNOWN_TTL_MS : KNOWN_TTL_MS);
    this.refreshing = false;
  }

  private async read(): Promise<JiraSignInAvailability> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), HEALTH_TIMEOUT_MS);
    timer.unref?.();
    try {
      const directory = await this.deps.directoryUrl();
      if ('error' in directory) return 'unknown';
      const response = await this.deps.fetch(`${directory.url}/healthz`, { redirect: 'error', signal: abort.signal });
      if (!response.ok) return 'unknown';
      const body = (await response.json()) as unknown;
      if (typeof body !== 'object' || body === null) return 'unknown';
      return (body as Record<string, unknown>)['jira'] === true ? 'available' : 'unavailable';
    } catch {
      return 'unknown';
    } finally {
      clearTimeout(timer);
    }
  }
}

const create = (): JiraSignInAvailabilityCheck =>
  new JiraSignInAvailabilityCheck({ directoryUrl: readDirectoryUrl, fetch: ((input, init) => globalThis.fetch(input, init)) as typeof fetch, now: Date.now });
let shared = create();

/** The last known value for this process; starts a background refresh when it is due. */
export function jiraSignInAvailability(signedIn: boolean): JiraSignInAvailability {
  return shared.current(signedIn);
}

/** Forgets the process's value. Tests only. */
export function resetJiraSignInAvailabilityForTests(): void {
  shared = create();
}
