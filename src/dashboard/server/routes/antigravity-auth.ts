/**
 * Antigravity sign-in routes for Settings → Providers → Google (PAN-6434 D12).
 *
 * - `GET /api/settings/antigravity-auth` → `{ installed, signedIn, setting, method, ready,
 *   error, keyringUnavailable, autoFallback }`: whether agy is installed, whether
 *   `agy login --status` exits 0 now (never cached), the `antigravity_auth` setting (`auto`
 *   when unset), the method a launch would use, the resolver's message when none is ready,
 *   agy's own keyring-unavailable marker when not signed in (D11; no path returned), and the
 *   resolved credential's fallback reason in automatic mode. No account name or email is
 *   returned.
 * - `POST /api/settings/antigravity-auth/sign-in` → a sign-in terminal (`startAuthTerminal`)
 *   running agy's own `agy login` (`--no-browser` on a headless host); `{ sessionName }` plus
 *   the terminal cookie. 409 when agy is not installed, 500 when its home cannot be made.
 * - `POST /api/settings/antigravity-auth/sign-out` → `agy logout`, then the status body.
 *   Sign-out is machine-wide: it signs out the operator's own agy too (D15). So a trial of the first day
 *   answers 409 to both and runs neither command (PAN-8467).
 * - `PUT /api/settings/antigravity-auth/mode { mode }` → saves the setting, then the status body.
 * - `GET /api/agents/:id/antigravity-credential` → the method and fallback the agent's last
 *   Antigravity launch resolved (`readAntigravityLaunchCredential`); 404 when none is
 *   recorded, 400 for an unsafe id. No credential value is returned.
 *
 * Rule R1: agy writes and keeps its own sign-in; Overdeck only runs `agy login`, `agy logout`,
 * `agy login --status` and, inside agy's data directory, a `stat` of its keyring marker. The
 * command is built from the resolved binary path and a fixed flag; no request text reaches it.
 * Every route validates the origin. None is in route-scopes.ts, so a remote credential needs
 * `admin`.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/http';

import { assertSafeAgentId } from '../../../lib/agents/agent-state-read.js';
import {
  agySignInCommand,
  AntigravityCredentialError,
  checkAgySignIn,
  invalidateAgySignInCache,
  readAgyKeyringMarker,
  readAntigravityLaunchCredential,
  resolveAntigravityCredential,
  runAgyCommand,
  type AgyKeyringMarker,
  type AntigravityAuthMethod,
} from '../../../lib/antigravity-auth.js';
import { isAntigravityAuthMode, saveAntigravityAuthSetting, type AntigravityAuthMode } from '../../../lib/antigravity-auth-setting.js';
import { invalidateAntigravityServedModels } from '../../../lib/antigravity-served-models.js';
import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { resolveHarnessBinary } from '../../../lib/harness-binary.js';
import { jsonResponse } from '../http-helpers.js';
import { trialSignInRefusal } from '../services/trial-sign-in.js';
import { isHeadlessAuthHost, startAuthTerminal } from './codex-auth.js';
import { httpHandler } from './http-handler.js';
import { validateOrigin } from './origin-validation.js';

export interface AntigravityAuthStatusBody {
  installed: boolean;
  signedIn: boolean;
  setting: AntigravityAuthMode;
  method: AntigravityAuthMethod | null;
  ready: boolean;
  error: string | null;
  keyringUnavailable: { recordedAt: string; retryAt: string } | null;
  autoFallback: { reason: 'not-signed-in' | 'keyring-unavailable' } | null;
}

const AGY_LOGOUT_TIMEOUT_MS = 10_000;
const NOT_INSTALLED = 'agy is not installed';
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function rejectInvalidOrigin(request: HttpServerRequest.HttpServerRequest): HttpServerResponse.HttpServerResponse | null {
  const check = validateOrigin(request);
  return check.ok ? null : jsonResponse({ error: check.error }, { status: 403 });
}

/** The status body; the sign-in check always runs fresh. */
export async function readAntigravityAuthStatusBody(): Promise<AntigravityAuthStatusBody> {
  const bin = await resolveHarnessBinary('antigravity');
  const signedIn = bin ? await checkAgySignIn({ binaryPath: bin, fresh: true }) : false;
  const setting = (await loadConfigNoMigration()).config.antigravityAuth ?? 'auto';
  const marker: AgyKeyringMarker | null = bin && !signedIn ? await readAgyKeyringMarker() : null;
  const keyringUnavailable = marker ? { recordedAt: marker.recordedAt, retryAt: marker.retryAt } : null;
  if (!bin) return { installed: false, signedIn, setting, method: null, ready: false, error: NOT_INSTALLED, keyringUnavailable, autoFallback: null };
  try {
    const credential = await resolveAntigravityCredential({ binaryPath: bin, checkSignIn: async () => signedIn, keyringMarker: async () => marker });
    return { installed: true, signedIn, setting, method: credential.method, ready: true, error: null, keyringUnavailable, autoFallback: credential.fallback ?? null };
  } catch (error) {
    if (!(error instanceof AntigravityCredentialError)) throw error;
    return { installed: true, signedIn, setting, method: null, ready: false, error: error.message, keyringUnavailable, autoFallback: null };
  }
}

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return text ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    return undefined;
  }
});

const getStatusRoute = HttpRouter.add(
  'GET',
  '/api/settings/antigravity-auth',
  httpHandler(Effect.gen(function* () {
    const refused = rejectInvalidOrigin(yield* HttpServerRequest.HttpServerRequest);
    if (refused) return refused;
    return jsonResponse(yield* Effect.promise(() => readAntigravityAuthStatusBody()));
  })),
);

const postSignInRoute = HttpRouter.add(
  'POST',
  '/api/settings/antigravity-auth/sign-in',
  httpHandler(Effect.gen(function* () {
    const refused = rejectInvalidOrigin(yield* HttpServerRequest.HttpServerRequest);
    if (refused) return refused;
    const bin = yield* Effect.promise(() => resolveHarnessBinary('antigravity'));
    if (!bin) return jsonResponse({ error: NOT_INSTALLED }, { status: 409 });
    const inTrial = yield* Effect.promise(() => trialSignInRefusal('agy', bin));
    if (inTrial !== null) return jsonResponse({ error: inTrial }, { status: 409 });
    invalidateAntigravityServedModels();
    const command = yield* Effect.promise(() => agySignInCommand(bin, { headless: isHeadlessAuthHost() }).catch((error: unknown) => ({ error: errorText(error) })));
    if (typeof command !== 'string') return jsonResponse(command, { status: 500 });
    const { sessionName, cookie } = yield* Effect.promise(() => startAuthTerminal(command));
    return jsonResponse({ sessionName }, { headers: { 'Set-Cookie': cookie } });
  })),
);

const postSignOutRoute = HttpRouter.add(
  'POST',
  '/api/settings/antigravity-auth/sign-out',
  httpHandler(Effect.gen(function* () {
    const refused = rejectInvalidOrigin(yield* HttpServerRequest.HttpServerRequest);
    if (refused) return refused;
    const bin = yield* Effect.promise(() => resolveHarnessBinary('antigravity'));
    if (!bin) return jsonResponse({ error: NOT_INSTALLED }, { status: 409 });
    const inTrial = yield* Effect.promise(() => trialSignInRefusal('agy', bin));
    if (inTrial !== null) return jsonResponse({ error: inTrial }, { status: 409 });
    const signedOut = yield* Effect.promise(() => runAgyCommand(bin, ['logout'], AGY_LOGOUT_TIMEOUT_MS).then((r) => r.code === 0));
    invalidateAgySignInCache();
    invalidateAntigravityServedModels();
    if (!signedOut) return jsonResponse({ error: 'agy logout failed' }, { status: 500 });
    return jsonResponse(yield* Effect.promise(() => readAntigravityAuthStatusBody()));
  })),
);

const putModeRoute = HttpRouter.add(
  'PUT',
  '/api/settings/antigravity-auth/mode',
  httpHandler(Effect.gen(function* () {
    const refused = rejectInvalidOrigin(yield* HttpServerRequest.HttpServerRequest);
    if (refused) return refused;
    const body = yield* readJsonBody;
    const mode = body && typeof body === 'object' ? (body as { mode?: unknown }).mode : undefined;
    if (!isAntigravityAuthMode(mode)) {
      return jsonResponse({ error: 'mode must be auto, google-sign-in, api-key or agent-platform' }, { status: 400 });
    }
    yield* Effect.promise(() => saveAntigravityAuthSetting(mode));
    return jsonResponse(yield* Effect.promise(() => readAntigravityAuthStatusBody()));
  })),
);

const getLaunchCredentialRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/antigravity-credential',
  httpHandler(Effect.gen(function* () {
    const refused = rejectInvalidOrigin(yield* HttpServerRequest.HttpServerRequest);
    if (refused) return refused;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    try {
      assertSafeAgentId(id);
    } catch {
      return jsonResponse({ error: 'invalid agent id' }, { status: 400 });
    }
    const record = yield* Effect.promise(() => readAntigravityLaunchCredential(id));
    if (!record) return jsonResponse({ error: 'no Antigravity launch recorded' }, { status: 404 });
    return jsonResponse(record);
  })),
);

export const antigravityAuthRouteLayer = Layer.mergeAll(
  getStatusRoute,
  postSignInRoute,
  postSignOutRoute,
  putModeRoute,
  getLaunchCredentialRoute,
);
