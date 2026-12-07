/**
 * Browser profile routes (PAN-6044, P8 of the browser epic PAN-6035, PRD §5.13).
 *
 * Thin routes over the `BrowserProfiles` service (src/lib/browser/profiles.ts). Every route
 * has an explicit `admin` row in route-scopes.ts until P6 decides what agents may reach; every
 * mutation calls the dashboard mutation guard first.
 *
 *   GET    /api/browser/profiles                          BrowserProfileList (runs the GC sweeps first)
 *   POST   /api/browser/profiles                          { name, bindTo? } → 201 BrowserProfileView
 *   PATCH  /api/browser/profiles/:profileId               { name } → BrowserProfileView
 *   DELETE /api/browser/profiles/:profileId               → { closedTabs }
 *   POST   /api/browser/profiles/:profileId/clear-cookies { scope: 'all' | 'google' } → { removed, reloadedTabs }
 *   PUT    /api/browser/profile-bindings                  { scope, profileId: string | null } → { ok: true }
 *   GET    /api/browser/settings                          → { defaultProfileId, scope, identity, ...General, executable }
 *   PUT    /api/browser/settings                          partial of the same → same (PAN-6039 adds the General keys
 *                                                         and executable, PAN-6047 a partial `network`; a bad value
 *                                                         is 400 invalid_settings naming it)
 *   POST   /api/browser/tabs/:tabId/reopen                { profileId?, executionHost? } → 201 snapshot (PAN-6047:
 *                                                         one of them; 400 same_partition when nothing changes)
 *
 * Errors: 400 invalid_name / same_profile / bad_request / invalid_settings, 404
 * profile_not_found, 409 profile_limit_reached / profile_read_only, 422 config_syntax_error,
 * and the host's answers through `browserErrorResponse`.
 */
import type { BrowserIdentityMode, BrowserProfileBindingScope, BrowserProfileScope } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import {
  BrowserCertificateNotFoundError,
  BrowserProfileLimitError,
  BrowserProfileNameError,
  BrowserProfileReadOnlyError,
  BrowserProfiles,
  BrowserSameProfileError,
  BrowserSettingsError,
  BROWSER_GENERAL_SETTING_KEYS,
  type BrowserProfileSettingsView,
  type BrowserProfilesError,
} from '../../../lib/browser/profiles.js';
import { isServerBrowserError } from '../../../lib/browser/host-errors.js';
import { jsonResponse } from '../http-helpers.js';
import { badRequest, browserErrorResponse, guardedBody, tabIdParam, type Body } from './browser.js';
import { parseExecutionHostInput } from '../../../lib/browser/execution-host.js';
import { httpHandler } from './http-handler.js';

/** Maps a profiles error to its HTTP answer. */
export function browserProfilesErrorResponse(error: BrowserProfilesError) {
  if (error instanceof BrowserProfileNameError) return jsonResponse({ error: 'invalid_name', message: error.message }, { status: 400 });
  if (error instanceof BrowserProfileLimitError) {
    return jsonResponse({ error: 'profile_limit_reached', maxProfiles: error.maxProfiles, message: error.message }, { status: 409 });
  }
  if (error instanceof BrowserProfileReadOnlyError) {
    return jsonResponse({ error: 'profile_read_only', profileId: error.profileId, message: error.message }, { status: 409 });
  }
  if (error instanceof BrowserSameProfileError) return jsonResponse({ error: 'same_profile', message: error.message }, { status: 400 });
  if (error instanceof BrowserCertificateNotFoundError) {
    return jsonResponse({ error: 'certificate_not_found', message: error.message }, { status: 404 });
  }
  if (error instanceof BrowserSettingsError) {
    return error.kind === 'syntax'
      ? jsonResponse({ error: 'config_syntax_error', message: error.message }, { status: 422 })
      : jsonResponse({ error: 'invalid_settings', message: error.message }, { status: 400 });
  }
  if (isServerBrowserError(error)) return browserErrorResponse(error);
  return jsonResponse({ error: 'browser_operation_failed', message: String(error) }, { status: 500 });
}

/** Runs a profiles operation and answers with its JSON, or the error's HTTP answer. */
export const answerProfiles = <A, R>(effect: Effect.Effect<A, BrowserProfilesError, R>, status = 200) =>
  effect.pipe(
    Effect.map((value) => jsonResponse(value, { status })),
    Effect.catch((error: BrowserProfilesError) => Effect.succeed(browserProfilesErrorResponse(error))),
  );

/** `{ kind: 'project', projectKey }`, `{ kind: 'issue', issueId }` or `{ kind: 'conversation', name }`. */
export function parseBindingScope(value: unknown): BrowserProfileBindingScope | null {
  if (typeof value !== 'object' || value === null) return null;
  const scope = value as Record<string, unknown>;
  const text = (key: string) => (typeof scope[key] === 'string' && scope[key] !== '' ? (scope[key] as string) : null);
  if (scope.kind === 'project' && text('projectKey')) return { kind: 'project', projectKey: text('projectKey')! };
  if (scope.kind === 'issue' && text('issueId')) return { kind: 'issue', issueId: text('issueId')!.toUpperCase() };
  if (scope.kind === 'conversation' && text('name')) return { kind: 'conversation', name: text('name')! };
  return null;
}

const BINDING_SCOPE_HINT =
  "scope must be { kind: 'project', projectKey }, { kind: 'issue', issueId } or { kind: 'conversation', name }.";

const profileIdParam = Effect.map(HttpRouter.params, (params) => params['profileId'] ?? '');

const listProfilesRoute = HttpRouter.add(
  'GET',
  '/api/browser/profiles',
  httpHandler(Effect.gen(function* () {
    const profiles = yield* BrowserProfiles;
    return yield* answerProfiles(profiles.list);
  })),
);

const createProfileRoute = HttpRouter.add(
  'POST',
  '/api/browser/profiles',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    if (typeof body.name !== 'string') return badRequest('name is required.');
    const bindTo = body.bindTo === undefined ? undefined : parseBindingScope(body.bindTo);
    if (bindTo === null) return badRequest(`bindTo: ${BINDING_SCOPE_HINT}`);
    const profiles = yield* BrowserProfiles;
    return yield* answerProfiles(profiles.create({ name: body.name, ...(bindTo === undefined ? {} : { bindTo }) }), 201);
  })),
);

const renameProfileRoute = HttpRouter.add(
  'PATCH',
  '/api/browser/profiles/:profileId',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    if (typeof body.name !== 'string') return badRequest('name is required.');
    const profileId = yield* profileIdParam;
    const profiles = yield* BrowserProfiles;
    return yield* answerProfiles(profiles.rename(profileId, body.name));
  })),
);

const deleteProfileRoute = HttpRouter.add(
  'DELETE',
  '/api/browser/profiles/:profileId',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const profileId = yield* profileIdParam;
    const profiles = yield* BrowserProfiles;
    return yield* answerProfiles(profiles.remove(profileId));
  })),
);

const clearCookiesRoute = HttpRouter.add(
  'POST',
  '/api/browser/profiles/:profileId/clear-cookies',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    if (body.scope !== 'all' && body.scope !== 'google') return badRequest("scope must be 'all' or 'google'.");
    const profileId = yield* profileIdParam;
    const profiles = yield* BrowserProfiles;
    return yield* answerProfiles(profiles.clearCookies(profileId, body.scope));
  })),
);

const setBindingRoute = HttpRouter.add(
  'PUT',
  '/api/browser/profile-bindings',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const scope = parseBindingScope(body.scope);
    if (!scope) return badRequest(BINDING_SCOPE_HINT);
    if (body.profileId !== null && (typeof body.profileId !== 'string' || body.profileId === '')) {
      return badRequest('profileId must be a profile id, or null to remove the binding.');
    }
    const profiles = yield* BrowserProfiles;
    return yield* answerProfiles(profiles.setBinding(scope, body.profileId).pipe(Effect.as({ ok: true })));
  })),
);

const getSettingsRoute = HttpRouter.add(
  'GET',
  '/api/browser/settings',
  httpHandler(Effect.gen(function* () {
    const profiles = yield* BrowserProfiles;
    return yield* answerProfiles(profiles.readSettings);
  })),
);

const SETTINGS_KEYS: readonly string[] = ['defaultProfileId', 'scope', 'identity', ...BROWSER_GENERAL_SETTING_KEYS];

const putSettingsRoute = HttpRouter.add(
  'PUT',
  '/api/browser/settings',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some((key) => !SETTINGS_KEYS.includes(key))) {
      return badRequest(`Set at least one of ${SETTINGS_KEYS.join(', ')}, and nothing else.`);
    }
    const profiles = yield* BrowserProfiles;
    return yield* answerProfiles(
      profiles.writeSettings({
        ...(body.defaultProfileId === undefined ? {} : { defaultProfileId: body.defaultProfileId as string }),
        ...(body.scope === undefined ? {} : { scope: body.scope as BrowserProfileScope }),
        ...(body.identity === undefined ? {} : { identity: body.identity as BrowserIdentityMode }),
        // PAN-6039: the door validates these and names a bad one.
        ...(Object.fromEntries(
          BROWSER_GENERAL_SETTING_KEYS.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]),
        ) as Partial<BrowserProfileSettingsView>),
      }),
    );
  })),
);

const reopenTabRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/reopen',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    // PAN-6047: profileId is optional when executionHost is given (operator route, D-12).
    const executionHost = body.executionHost === undefined ? undefined : parseExecutionHostInput(body.executionHost);
    if (executionHost === null) return badRequest("executionHost must be { kind: 'local' } or { kind: 'linked', environmentId }.");
    if (body.profileId !== undefined && (typeof body.profileId !== 'string' || body.profileId === '')) return badRequest('profileId must be a profile id.');
    if (body.profileId === undefined && executionHost === undefined) return badRequest('profileId or executionHost is required.');
    const tabId = yield* tabIdParam;
    const profiles = yield* BrowserProfiles;
    return yield* answerProfiles(
      profiles.reopen(tabId, {
        ...(typeof body.profileId === 'string' ? { profileId: body.profileId } : {}),
        ...(executionHost === undefined ? {} : { executionHost }),
      }),
      201,
    );
  })),
);

export const browserProfilesRouteLayer = Layer.mergeAll(
  listProfilesRoute,
  createProfileRoute,
  renameProfileRoute,
  deleteProfileRoute,
  clearCookiesRoute,
  setBindingRoute,
  getSettingsRoute,
  putSettingsRoute,
  reopenTabRoute,
);
