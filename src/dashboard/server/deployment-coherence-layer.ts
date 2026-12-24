/**
 * The typed files-changed error on every failed API request (PAN-7119 D-10, WI-8).
 *
 * When the dashboard's files are replaced under it, a route either catches the
 * failed lazy `import()` and answers 500, or the import rejects and the route
 * fails as a defect that the server answers with an empty 500. While
 * `/api/health` reports the deployment incoherent, this global middleware
 * rewrites both into status 500 with `{ error, code, detail }`: the error names
 * the cause and the fix, `code` is `dashboard-files-changed`, and `detail` is
 * the original error text. The status stays 500 because several clients treat
 * 503 as "restarting". Every other answer, and every answer of a coherent
 * server, passes through unchanged.
 *
 * Everything is imported statically: the middleware must work after the lazy
 * chunks are gone. It is the first layer of `makeRoutesLayer`, so it wraps
 * every other one.
 */

import { Cause, Effect, Exit } from 'effect';
import { HttpRouter, HttpServerError, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import { DASHBOARD_FILES_CHANGED_CODE, dashboardFilesChangedMessage } from '../../lib/deploy/deployment-coherence.js';
import { buildDashboardHealthResponse } from './health-response.js';
import { jsonResponse } from './http-helpers.js';

const MAX_DETAIL_CHARS = 500;

type ReadHealth = () => Promise<{ readonly body: { readonly deploymentCoherent: boolean } }>;

function isApiPath(url: string): boolean {
  const path = url.split('?', 1)[0] ?? '';
  return path.startsWith('/api/');
}

/** The original error text of a 500 answer: its JSON `error`, else its text, else null. */
function responseDetail(response: HttpServerResponse.HttpServerResponse): string | null {
  const body = response.body as { _tag?: string; body?: unknown };
  if (body._tag !== 'Uint8Array' || !(body.body instanceof Uint8Array)) return null;
  const text = new TextDecoder().decode(body.body);
  if (text === '') return null;
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed?.error === 'string') return parsed.error;
  } catch {
    // Not JSON: keep the text.
  }
  return text;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function typedAnswer(detail: string | null): HttpServerResponse.HttpServerResponse {
  return jsonResponse({
    error: dashboardFilesChangedMessage(),
    code: DASHBOARD_FILES_CHANGED_CODE,
    detail: detail === null ? null : detail.slice(0, MAX_DETAIL_CHARS),
  }, { status: 500 });
}

async function isIncoherent(readHealth: ReadHealth): Promise<boolean> {
  try {
    return (await readHealth()).body.deploymentCoherent === false;
  } catch {
    return false;
  }
}

export function makeDeploymentCoherenceLayer(readHealth: ReadHealth = buildDashboardHealthResponse) {
  return HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!isApiPath(request.url)) return yield* httpEffect;

        const exit = yield* Effect.exit(httpEffect);
        if (Exit.isSuccess(exit)) {
          const response = exit.value;
          if (response.status !== 500 || !(yield* Effect.promise(() => isIncoherent(readHealth)))) return response;
          const detail = responseDetail(response);
          console.error(`[deployment-coherence] ${request.method} ${request.url} answered 500 after the dashboard's files changed:`, detail);
          return typedAnswer(detail);
        }

        const cause = exit.cause;
        if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause);
        const error = Cause.squash(cause);
        if (HttpServerError.isHttpServerError(error) || !(yield* Effect.promise(() => isIncoherent(readHealth)))) {
          return yield* Effect.failCause(cause);
        }
        console.error(`[deployment-coherence] ${request.method} ${request.url} failed after the dashboard's files changed:`, error);
        return typedAnswer(errorText(error));
      }),
    { global: true },
  );
}

export const deploymentCoherenceLayer = makeDeploymentCoherenceLayer();
