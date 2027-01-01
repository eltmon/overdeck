/**
 * PAN-8316: the message that waits on the first screen, and which account it goes to.
 *
 * - `GET /api/waiting-start` (`read:conversations`): the current `WaitingStartState`.
 * - `POST /api/start-account` (`operate`): `{ "account": "claude" | "chatgpt" | "google" | null,
 *   "conversation"?: string, "automatic"?: true }`. An account becomes the default of new conversations, and the waiting
 *   message of `conversation` goes to it. Null asks the question of that conversation again. Returns
 *   `StartAccountChoice`; 400 for another body, 404 for an unknown conversation, 409 with `code`
 *   `not-offered`, `already-started`, `being-sent` or `default-set`, 500 when the default could not be stored.
 *   `automatic` (PAN-8322): Home made the only account the default, and nobody clicked. So a default model that
 *   somebody saved meanwhile stays (`default-set`), and a sign-in to another account goes on.
 *
 * The POST is guarded as the PUT of `routes/home-view.ts`.
 */
import { isStartAccount, SIGN_IN_PROGRAM_OF, type StartAccount, type StartAccountChoice } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { chooseStartAccount, type StartAccountChoiceResult } from '../../../lib/overdeck/start-account-choice.js';
import { readWaitingStart } from '../../../lib/overdeck/waiting-start.js';
import { getEventStore } from '../event-store.js';
import { jsonResponse } from '../http-helpers.js';
import { wakePageStatus } from '../services/page-status-wake.js';
import { sharedSetupInstaller } from '../services/setup-installs.js';
import { sharedSignIns } from '../services/setup-sign-in.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const REFUSALS = {
  'no-conversation': 'Conversation not found',
  'not-offered': 'This account cannot be used on this computer',
  'already-started': 'The conversation does not wait any more',
  'being-sent': 'The message may have gone out already',
  'default-set': 'Somebody chose a default model',
} as const;

const getWaitingStartRoute = HttpRouter.add(
  'GET',
  '/api/waiting-start',
  httpHandler(Effect.sync(() => jsonResponse(readWaitingStart()))),
);

interface ChoiceBody {
  readonly account: StartAccount | null;
  readonly conversation?: string | undefined;
  readonly automatic?: boolean | undefined;
}

function parseBody(text: string): ChoiceBody | null {
  let body: { account?: unknown; conversation?: unknown; automatic?: unknown } | null;
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return null;
  }
  const { account, conversation, automatic } = body ?? {};
  if (conversation !== undefined && (typeof conversation !== 'string' || conversation === '')) return null;
  if (automatic !== undefined) {
    return automatic === true && conversation === undefined && isStartAccount(account) ? { account, automatic } : null;
  }
  if (account === null) return conversation === undefined ? null : { account, conversation };
  return isStartAccount(account) ? { account, conversation } : null;
}

async function answerChoice({ account, conversation, automatic }: ChoiceBody): Promise<ReturnType<typeof jsonResponse>> {
  let result: StartAccountChoiceResult;
  try {
    result = await chooseStartAccount({ account, conversation, automatic, targets: sharedSetupInstaller().report().targets });
  } catch (error) {
    // The reason can name a path, so only the log gets it.
    console.error('[start-account] the choice was not stored:', error);
    return jsonResponse({ error: 'The account could not be stored' }, { status: 500 });
  }
  if (result.kind === 'refused') {
    return jsonResponse({ error: REFUSALS[result.code], code: result.code }, { status: result.code === 'no-conversation' ? 404 : 409 });
  }
  // PAN-8317: nobody waits for the end of the old program.
  if (!automatic) {
    void sharedSignIns().accountChosen(account && SIGN_IN_PROGRAM_OF[account], conversation)
      .catch(() => console.warn('[start-account] the sign-in of another account could not be ended'));
  }
  if (conversation !== undefined) {
    getEventStore().emitOnly({ type: 'conversation.created', timestamp: new Date().toISOString(), payload: { conversationName: conversation } });
  }
  wakePageStatus('waitingStart');
  const choice: StartAccountChoice = { model: result.model, ...readWaitingStart() };
  return jsonResponse(choice);
}

const postStartAccountRoute = HttpRouter.add(
  'POST',
  '/api/start-account',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rejected = rejectUnsafeDashboardMutationRequest(request);
    if (rejected) return rejected;
    const body = parseBody(yield* request.text);
    if (!body) return jsonResponse({ error: 'account must be "claude", "chatgpt" or "google", or null with a conversation' }, { status: 400 });
    return yield* Effect.promise(() => answerChoice(body));
  })),
);

export const startAccountRouteLayer = Layer.mergeAll(getWaitingStartRoute, postStartAccountRoute);
