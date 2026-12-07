/**
 * Agent HTTP sign-in credentials per tab (PAN-6043, P7 of the browser epic PAN-6035, PRD D-8,
 * ORCA-39). `browser_emulate credentials` stores them here; `document-fetch.ts` `requestAuth`
 * asks `takeAgentCredentials` before it shows a sign-in dialog.
 *
 * Credentials answer only a server challenge (never a proxy's) from the one origin they were set
 * for, and only once per origin per navigation generation, so a wrong password shows the normal
 * dialog instead of looping. They live in memory only (a WeakMap keyed by the tab): never logged,
 * written to disk, put in status (status shows only the origin) or echoed. A leaf module, so
 * `document-fetch.ts` gains no dependency on the agent layer.
 */

export interface AgentCredentials {
  readonly username: string;
  readonly password: string;
  /** `scheme://host[:port]`, as Chromium reports a challenge's origin. */
  readonly origin: string;
  /** The agent that set them, or `operator`. */
  readonly owner: string;
}

interface Stored extends AgentCredentials {
  /** Origin → the navigation generation it was answered in. */
  readonly answered: Map<string, number>;
}

const stored = new WeakMap<object, Stored>();

/** Stores the tab's credentials (null clears them). */
export function setAgentCredentials(tab: object, credentials: AgentCredentials | null): void {
  if (credentials === null) stored.delete(tab);
  else stored.set(tab, { ...credentials, answered: new Map() });
}

/** D-18: only the origin, never the username or password. */
export function credentialsOriginOf(tab: object): { readonly origin: string } | null {
  const credentials = stored.get(tab);
  return credentials ? { origin: credentials.origin } : null;
}

/** Who set the tab's credentials, or null. */
export function credentialsOwnerOf(tab: object): string | null {
  return stored.get(tab)?.owner ?? null;
}

/**
 * The credentials to answer `challenge` with, or null when the normal dialog must show: none are
 * set, the challenge is a proxy's, it comes from another origin, or this origin was already
 * answered in the tab's current navigation generation.
 */
export function takeAgentCredentials(
  tab: { readonly navigationGeneration: number },
  challenge: { readonly source?: string; readonly origin: string },
): { readonly username: string; readonly password: string } | null {
  const credentials = stored.get(tab);
  if (!credentials || challenge.source === 'Proxy' || challenge.origin !== credentials.origin) return null;
  if (credentials.answered.get(challenge.origin) === tab.navigationGeneration) return null;
  credentials.answered.set(challenge.origin, tab.navigationGeneration);
  return { username: credentials.username, password: credentials.password };
}

/** D-17: the claim ended; forget the credentials. */
export async function endCredentials(tab: object): Promise<void> {
  stored.delete(tab);
}
