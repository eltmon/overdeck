/**
 * Who is in a chat place, for the last look before a message goes out by itself (PAN-8410).
 *
 * Slack names every member and says of each one whether they belong to the workspace. Google Chat does not: the connect
 * Worker passes on only an id and a name, so the card says that the owner has to look themselves.
 */
import type { ChatPlaceRef } from '../../../lib/overdeck/chat-place-records.js';
import { type PlacePeople, PlaceTooBig } from './approval-last-look.js';
import { currentIntegrationTokens, type IntegrationTokens } from './integration-tokens.js';
import { isOutsideSlackWorkspace, listSlackChannelMemberIds } from './slack-web-api.js';

function slackTokens(): IntegrationTokens {
  const tokens = currentIntegrationTokens();
  if (tokens === null) throw new Error('Slack is not connected');
  return tokens;
}

export const placePeople: PlacePeople = {
  async members({ provider, installationId, place }: ChatPlaceRef) {
    if (provider === 'google-chat') return null;
    const { ids, truncated } = await listSlackChannelMemberIds({ tokens: slackTokens() }, installationId, place);
    if (truncated) throw new PlaceTooBig();
    return ids;
  },
  // Only asked about somebody that `members` named, so never for Google Chat.
  isOutside: async ({ installationId }, personId) => isOutsideSlackWorkspace({ tokens: slackTokens() }, installationId, personId),
};
