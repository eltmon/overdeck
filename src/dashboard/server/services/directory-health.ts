/**
 * What the overdeck.ai directory says about itself at `/healthz`: `{ ok, linear, slack, jira, googleChat, … }`,
 * where a provider's key is true when overdeck.ai holds that app's secrets.
 *
 * Nothing here is cached. The Jira sign-in keeps its own value (jira-sign-in-availability.ts), and
 * `googleChatOffered` runs on a click (PAN-7720 D-1). A machine whose directory is not online must not
 * ask, because a signed-out machine opens no connection to overdeck.ai (configuration/remote-access.mdx).
 */
import { readDirectoryUrl } from '../../../lib/anywhere/directory-config.js';
import { networkFetch } from '../../../lib/network/outbound.js';
import { withRequestLimit } from '../../../lib/time-limit.js';

export const HEALTH_TIMEOUT_MS = 5_000;

export interface DirectoryHealthDeps {
  directoryUrl: typeof readDirectoryUrl;
  readonly fetch: typeof fetch;
}

export const directoryHealthDeps: DirectoryHealthDeps = {
  directoryUrl: readDirectoryUrl,
  fetch: ((input, init) => globalThis.fetch(input, init)) as typeof fetch,
};

/** The answer of `/healthz`; null for every failure. */
export async function readDirectoryHealth(deps: DirectoryHealthDeps = directoryHealthDeps): Promise<Readonly<Record<string, unknown>> | null> {
  try {
    const directory = await deps.directoryUrl();
    if ('error' in directory) return null;
    const body = await withRequestLimit('overdeck.ai health', HEALTH_TIMEOUT_MS, async (signal): Promise<unknown> => {
      const response = await networkFetch(`${directory.url}/healthz`, { redirect: 'error', signal }, { fetchImpl: deps.fetch });
      return response.ok ? await response.json() : null;
    });
    return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Whether overdeck.ai offers the Google Chat app; null when it did not say. A Worker older than
 * PAN-7672 has no `googleChat` key, and it would let the install request run into its timeout.
 */
export async function googleChatOffered(deps?: DirectoryHealthDeps): Promise<boolean | null> {
  const health = await readDirectoryHealth(deps);
  return health === null ? null : health['googleChat'] === true;
}
