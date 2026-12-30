/**
 * PAN-8220: whether everybody in a Slack channel or Google Chat space may use Overdeck already, so that
 * "People to allow" has nothing to ask.
 *
 * In doubt somebody is left, and the notice stays: after a failed read, for a list that was cut off or is
 * empty, and for a connection that is not known or that another machine serves. Neither list has bots, so
 * Overdeck itself is never the one who is left. Every call behind it has a time limit of its own.
 */
import { ensureEnvironmentIdentity } from '../../../lib/environment-identity.js';
import type { ChatPlaceRef } from '../../../lib/overdeck/chat-place-records.js';
import { currentDirectoryClient } from './directory-client.js';
import { listGoogleChatMembers } from './google-chat-lists.js';
import { currentIntegrationInstalls } from './integration-installs.js';
import { currentIntegrationTokens } from './integration-tokens.js';
import { listSlackChannelMembers } from './slack-web-api.js';

async function peopleOf({ provider, installationId, place }: ChatPlaceRef): Promise<{ readonly members: ReadonlyArray<{ readonly id: string }>; readonly truncated: boolean } | null> {
  if (provider === 'google-chat') return listGoogleChatMembers({ directory: currentDirectoryClient() }, installationId, place);
  const tokens = currentIntegrationTokens();
  return tokens ? listSlackChannelMembers({ tokens }, installationId, place) : null;
}

/** Never rejects. */
export async function everybodyAllowed(ref: ChatPlaceRef): Promise<boolean> {
  try {
    const install = await currentIntegrationInstalls()?.get(ref.provider, ref.installationId);
    if (!install || install.environmentId !== (await ensureEnvironmentIdentity()).environmentId) return false;
    const people = await peopleOf(ref);
    if (!people || people.truncated || people.members.length === 0) return false;
    const allowed = new Set([install.installer.id, ...install.allowlist.map(({ id }) => id)]);
    return people.members.every(({ id }) => allowed.has(id));
  } catch {
    return false;
  }
}
