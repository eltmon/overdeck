/**
 * The spaces and the people of one Google Chat connection, for Settings and `pan integrations`
 * (PAN-7720 WI-3). Only the connect Worker can ask Google, so every call is an `integration-chat` frame
 * (PAN-7717).
 *
 * These calls do not go through google-chat-api.ts: it turns every `IntegrationRequestError` into a
 * `GoogleChatPostError`, and the routes need the original, for example `not_target_machine` (D-5).
 *
 * The people list is bounded (D-6), because it shares the Worker's limit of 120 calls a minute with
 * this machine's posts: at most 20 `people` calls, one after the other, none started later than 15
 * seconds after the first, and it never waits for `try_later`. The space used last comes first. With a
 * place (PAN-7895) it is the people of that one space, and a refusal is an error and no empty list.
 */
import type { IntegrationChatAnswer, IntegrationChatCall, IntegrationChatError, IntegrationChatSpace } from '@overdeck/contracts';

import { IntegrationRequestError, requestIntegration, type IntegrationDirectoryPort } from './integration-requests.js';
import { INTEGRATION_USER_ID_RE, memberText, type LinearMember } from './linear-agent-api.js';

/** The most spaces the Worker answers (`SPACES_MAX` in services/connect). */
const SPACES_MAX = 500;
export const PEOPLE_CALLS_MAX = 20;
export const PEOPLE_WINDOW_MS = 15_000;

/** The Worker, or Google through it, refused a list. The message is fixed and holds no name. */
export class GoogleChatListError extends Error {
  constructor(readonly reason: IntegrationChatError) {
    super(reason === 'try_later' ? 'Google Chat asks to wait. Try again in a minute.' : 'Google Chat did not answer. Try again.');
    this.name = 'GoogleChatListError';
  }
}

/** The connection does not have the space whose people were asked for (PAN-7895). */
export class GoogleChatPlaceError extends Error {
  constructor() {
    super('Overdeck is not in this space any more.');
    this.name = 'GoogleChatPlaceError';
  }
}

export interface GoogleChatSpaceRow {
  readonly id: string;
  readonly name: string | null;
}

export interface GoogleChatListDeps {
  readonly directory: IntegrationDirectoryPort | null;
}

async function ask<O extends 'spaces' | 'people'>(
  { directory }: GoogleChatListDeps,
  workspaceId: string,
  call: IntegrationChatCall & { readonly op: O },
): Promise<Extract<IntegrationChatAnswer, { op: O }>> {
  const result = await requestIntegration(directory, { type: 'integration-chat', provider: 'google-chat', workspaceId, call });
  if (!result.ok) throw new GoogleChatListError(result.error);
  if (result.answer.op !== call.op) throw new IntegrationRequestError('malformed_answer', 'overdeck.ai answered another request');
  return result.answer as Extract<IntegrationChatAnswer, { op: O }>;
}

/** The spaces without direct messages, the one used last first. */
async function sharedSpaces(deps: GoogleChatListDeps, workspaceId: string): Promise<{ spaces: readonly IntegrationChatSpace[]; truncated: boolean }> {
  const { spaces } = await ask(deps, workspaceId, { op: 'spaces' });
  return { spaces: spaces.filter((space) => !space.direct), truncated: spaces.length >= SPACES_MAX };
}

/** By name, the ones without a name last. Direct messages are left out: the Worker does not say whose they are (D-7). */
export async function listGoogleChatSpaces(
  deps: GoogleChatListDeps,
  workspaceId: string,
): Promise<{ readonly spaces: readonly GoogleChatSpaceRow[]; readonly truncated: boolean }> {
  const { spaces, truncated } = await sharedSpaces(deps, workspaceId);
  const named = spaces.map(({ space, name }) => ({ id: space, name: memberText(name) || null }));
  named.sort((a, b) => Number(a.name === null) - Number(b.name === null) || (a.name ?? a.id).localeCompare(b.name ?? b.id) || a.id.localeCompare(b.id));
  return { spaces: named, truncated };
}

/** Google or the way to it is in trouble: the next call would meet the same, but what was found is good. */
function endsList(error: unknown): boolean {
  if (error instanceof GoogleChatListError) return error.reason === 'try_later';
  return error instanceof IntegrationRequestError && (error.code === 'timeout' || error.code === 'upstream_unavailable');
}

/** Everybody in the connection's spaces, or in the space `place` only, each person once, by name. */
export async function listGoogleChatMembers(
  deps: GoogleChatListDeps & { readonly now?: () => number },
  workspaceId: string,
  place?: string,
): Promise<{ readonly members: readonly LinearMember[]; readonly truncated: boolean; readonly place?: GoogleChatSpaceRow }> {
  const now = deps.now ?? Date.now;
  const found = new Map<string, LinearMember>();
  const all = await sharedSpaces(deps, workspaceId);
  const one = place === undefined ? undefined : all.spaces.find(({ space }) => space === place);
  if (place !== undefined && !one) throw new GoogleChatPlaceError();
  const spaces = one ? [one] : all.spaces;
  const answer = (truncated: boolean) => ({
    members: [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    truncated,
    ...(one ? { place: { id: one.space, name: memberText(one.name) || null } } : {}),
  });

  const startedAt = now();
  let calls = 0;
  for (const { space } of spaces) {
    let page: string | null = null;
    do {
      if (calls >= PEOPLE_CALLS_MAX || now() - startedAt > PEOPLE_WINDOW_MS) return answer(true);
      calls += 1;
      try {
        const { people, nextPage }: Extract<IntegrationChatAnswer, { op: 'people' }> = await ask(deps, workspaceId, { op: 'people', space, page });
        for (const person of people) {
          const name = memberText(person.name);
          if (name !== '' && INTEGRATION_USER_ID_RE.test(person.id) && !found.has(person.id)) found.set(person.id, { id: person.id, name, displayName: name });
        }
        page = nextPage;
      } catch (error) {
        if (endsList(error)) {
          if (found.size > 0) return answer(true);
          throw error;
        }
        if (!(error instanceof GoogleChatListError)) throw error;
        // Overdeck has left this space, or Google refused it: the others can still answer.
        if (one) {
          if (found.size > 0) return answer(true);
          throw error.reason === 'unknown_space' ? new GoogleChatPlaceError() : error;
        }
        page = null;
      }
    } while (page !== null);
  }
  return answer(!one && all.truncated);
}
