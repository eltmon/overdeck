/**
 * Saved-password routes (PAN-6046, P10 of the browser epic PAN-6035, PRD §5.7, D-8, D-9).
 *
 * Thin routes over the `BrowserPasswords` service (src/lib/browser/passwords/service.ts). Every
 * route has an `admin` row in route-scopes.ts and additionally answers only a person's dashboard
 * session (root session, paired device, paired phone): an agent or CLI token, the internal token,
 * a linked machine or a connector gets 403 `person_only` (D-8). Every mutation calls the dashboard
 * mutation guard first. When passwords are unavailable every route but `status` answers 409
 * `passwords_unavailable { reason, message }`.
 *
 *   GET    /api/browser/passwords/status                                → BrowserPasswordsStatus
 *   GET    /api/browser/passwords/:profileId/entries                    → { entries, neverOrigins }
 *   POST   /api/browser/passwords/:profileId/entries                    { site, username, password, note } → 201 summary
 *   PUT    /api/browser/passwords/:profileId/entries/:entryId           partial { site, username, password, note } → summary
 *   DELETE /api/browser/passwords/:profileId/entries/:entryId           → 204
 *   DELETE /api/browser/passwords/:profileId/entries                    → { deleted }
 *   DELETE /api/browser/passwords/:profileId/never?origin=<origin>      → 204
 *   POST   /api/browser/passwords/reauth                                { password, purpose, tabId? } → { ok, fillTicket? }
 *   POST   /api/browser/passwords/:profileId/entries/:entryId/reveal    → { password, note } (Cache-Control: no-store)
 *
 * No answer but reveal carries a password or note, and no error echoes a submitted value (NFR-1).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { BrowserPasswords, type BrowserPasswordsError } from '../../../lib/browser/passwords/service.js';
import { jsonResponse } from '../http-helpers.js';
import { credentialKey, isPersonCredential } from '../person-credential.js';
import { badRequest, guardedBody } from './browser.js';
import { resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const MAX_FIELD = 1000;

/** Maps a service error to its HTTP answer. */
export function browserPasswordsErrorResponse(error: BrowserPasswordsError) {
  return jsonResponse({ error: error.code, message: error.detail, ...(error.extra ?? {}) }, { status: error.status });
}

const noStore = (response: HttpServerResponse.HttpServerResponse) =>
  HttpServerResponse.setHeader(response, 'Cache-Control', 'no-store');

const PERSON_ONLY = () =>
  noStore(
    jsonResponse(
      { error: 'person_only', message: 'Only the dashboard in a browser or a paired device can use saved passwords.' },
      { status: 403 },
    ),
  );

/** D-8: the person's credential key, or the 403 answer. */
export const person = Effect.map(HttpServerRequest.HttpServerRequest, (request) => {
  const credential = resolveRequestCredential(request);
  const key = isPersonCredential(credential) ? credentialKey(credential) : null;
  return key === null ? { key: null, rejection: PERSON_ONLY() } : { key, rejection: null };
});

export const answer = <A>(effect: Effect.Effect<A, BrowserPasswordsError, BrowserPasswords>, status = 200) =>
  effect.pipe(
    Effect.map((value) =>
      noStore(status === 204 ? HttpServerResponse.empty({ status }) : jsonResponse(value, { status })),
    ),
    Effect.catch((error: BrowserPasswordsError) => Effect.succeed(noStore(browserPasswordsErrorResponse(error)))),
  );

const params = Effect.map(HttpRouter.params, (values) => ({
  profileId: values['profileId'] ?? '',
  entryId: values['entryId'] ?? '',
}));

const text = (value: unknown, max = MAX_FIELD): string | null =>
  typeof value === 'string' && value.length <= max ? value : null;

const optionalText = (body: Record<string, unknown>, key: string): string | undefined | null =>
  body[key] === undefined ? undefined : text(body[key]);

const statusRoute = HttpRouter.add(
  'GET',
  '/api/browser/passwords/status',
  httpHandler(
    Effect.gen(function* () {
      const { rejection } = yield* person;
      if (rejection) return rejection;
      const service = yield* BrowserPasswords;
      return noStore(jsonResponse(yield* service.status));
    }),
  ),
);

const listRoute = HttpRouter.add(
  'GET',
  '/api/browser/passwords/:profileId/entries',
  httpHandler(
    Effect.gen(function* () {
      const { rejection } = yield* person;
      if (rejection) return rejection;
      const { profileId } = yield* params;
      const service = yield* BrowserPasswords;
      return yield* answer(service.list(profileId));
    }),
  ),
);

const addRoute = HttpRouter.add(
  'POST',
  '/api/browser/passwords/:profileId/entries',
  httpHandler(
    Effect.gen(function* () {
      const { rejection: guard, body } = yield* guardedBody;
      if (guard) return guard;
      const { rejection } = yield* person;
      if (rejection) return rejection;
      const site = text(body.site, 2048);
      const username = text(body.username ?? '');
      const password = text(body.password);
      const note = text(body.note ?? '');
      if (site === null || username === null || password === null || note === null) {
        return badRequest('Send { site, username, password, note } as strings (at most 1000 characters each).');
      }
      const { profileId } = yield* params;
      const service = yield* BrowserPasswords;
      return yield* answer(service.add(profileId, { site, username, password, note }), 201);
    }),
  ),
);

const editRoute = HttpRouter.add(
  'PUT',
  '/api/browser/passwords/:profileId/entries/:entryId',
  httpHandler(
    Effect.gen(function* () {
      const { rejection: guard, body } = yield* guardedBody;
      if (guard) return guard;
      const { rejection } = yield* person;
      if (rejection) return rejection;
      const site = body.site === undefined ? undefined : text(body.site, 2048);
      const username = optionalText(body, 'username');
      const password = optionalText(body, 'password');
      const note = optionalText(body, 'note');
      if (site === null || username === null || password === null || note === null) {
        return badRequest('Send any of { site, username, password, note } as strings (at most 1000 characters each).');
      }
      const { profileId, entryId } = yield* params;
      const service = yield* BrowserPasswords;
      return yield* answer(
        service.edit(profileId, entryId, {
          ...(site === undefined ? {} : { site }),
          ...(username === undefined ? {} : { username }),
          ...(password === undefined ? {} : { password }),
          ...(note === undefined ? {} : { note }),
        }),
      );
    }),
  ),
);

const deleteRoute = HttpRouter.add(
  'DELETE',
  '/api/browser/passwords/:profileId/entries/:entryId',
  httpHandler(
    Effect.gen(function* () {
      const { rejection: guard } = yield* guardedBody;
      if (guard) return guard;
      const { rejection } = yield* person;
      if (rejection) return rejection;
      const { profileId, entryId } = yield* params;
      const service = yield* BrowserPasswords;
      return yield* answer(service.remove(profileId, entryId), 204);
    }),
  ),
);

const deleteAllRoute = HttpRouter.add(
  'DELETE',
  '/api/browser/passwords/:profileId/entries',
  httpHandler(
    Effect.gen(function* () {
      const { rejection: guard } = yield* guardedBody;
      if (guard) return guard;
      const { rejection } = yield* person;
      if (rejection) return rejection;
      const { profileId } = yield* params;
      const service = yield* BrowserPasswords;
      return yield* answer(service.removeAll(profileId));
    }),
  ),
);

const forgetNeverRoute = HttpRouter.add(
  'DELETE',
  '/api/browser/passwords/:profileId/never',
  httpHandler(
    Effect.gen(function* () {
      const { rejection: guard } = yield* guardedBody;
      if (guard) return guard;
      const { rejection } = yield* person;
      if (rejection) return rejection;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const origin = new URL(request.url, 'http://localhost').searchParams.get('origin') ?? '';
      if (!origin) return badRequest('origin is required.');
      const { profileId } = yield* params;
      const service = yield* BrowserPasswords;
      return yield* answer(service.forgetNever(profileId, origin), 204);
    }),
  ),
);

const reauthRoute = HttpRouter.add(
  'POST',
  '/api/browser/passwords/reauth',
  httpHandler(
    Effect.gen(function* () {
      const { rejection: guard, body } = yield* guardedBody;
      if (guard) return guard;
      const { key, rejection } = yield* person;
      if (rejection || key === null) return rejection ?? PERSON_ONLY();
      const password = text(body.password, 4096);
      const purpose = body.purpose;
      const tabId = body.tabId === undefined ? undefined : text(body.tabId, 200);
      if (password === null || (purpose !== 'reveal' && purpose !== 'fill') || tabId === null) {
        return badRequest("Send { password, purpose: 'reveal' | 'fill', tabId? }.");
      }
      const service = yield* BrowserPasswords;
      return yield* answer(service.reauth(key, { password, purpose, ...(tabId === undefined ? {} : { tabId }) }));
    }),
  ),
);

const revealRoute = HttpRouter.add(
  'POST',
  '/api/browser/passwords/:profileId/entries/:entryId/reveal',
  httpHandler(
    Effect.gen(function* () {
      const { rejection: guard } = yield* guardedBody;
      if (guard) return guard;
      const { key, rejection } = yield* person;
      if (rejection || key === null) return rejection ?? PERSON_ONLY();
      const { profileId, entryId } = yield* params;
      const service = yield* BrowserPasswords;
      return yield* answer(service.reveal(profileId, entryId, key));
    }),
  ),
);

export const browserPasswordsRouteLayer = Layer.mergeAll(
  statusRoute,
  listRoute,
  addRoute,
  editRoute,
  deleteRoute,
  deleteAllRoute,
  forgetNeverRoute,
  reauthRoute,
  revealRoute,
);
