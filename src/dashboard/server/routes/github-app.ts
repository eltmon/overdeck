/**
 * The user's GitHub App: view, guided setup and check (PAN-6896 WI-12).
 *
 * - `GET /api/github/app` is the data of Settings → GitHub and of the Needs-you item. A paired
 *   phone reads it too. Only a root session on this machine gets `canConnect` and the start link,
 *   because the link holds the one-time state value and GitHub returns to localhost (D-4).
 * - `POST /api/github/app/connect` opens the setup: mutation guard, then root credentials, then a
 *   trusted local request.
 * - `POST /api/github/app/check` compares the App with the list now.
 *
 * No answer carries the App's key, its webhook secret or a manifest code (NFR-1).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';
import type { GitHubAppOwnerChoice, GitHubAppView } from '@overdeck/contracts';

import { gitHubAppRequirements } from '../../../lib/github-app-check.js';
import { readAppSlug, readSetupState } from '../../../lib/github-app-credential-store.js';
import { ownerChoices, type AppOwner } from '../../../lib/github-app-manifest.js';
import { getGitHubLogin } from '../../../lib/github-quota/identity.js';
import { collectGitHubIdentities } from '../../../lib/github-repo-identity.js';
import { jsonResponse } from '../http-helpers.js';
import { gitHubAppCheckSnapshot, runGitHubAppCheck } from '../services/github-app-check-service.js';
import { gitHubAppConnectService, installUrlFor } from '../services/github-app-connect.js';
import {
  isTrustedLocalCaller,
  rejectUnauthorizedDashboardRequest,
  rejectUnsafeDashboardMutationRequest,
  resolveRequestCredential,
} from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const NO_STORE = { 'Cache-Control': 'no-store' };
const USER_ONLY: readonly GitHubAppOwnerChoice[] = [{ kind: 'user', login: null }];

async function readView(request: HttpServerRequest.HttpServerRequest): Promise<GitHubAppView> {
  const service = gitHubAppConnectService();
  const [state, storedSlug, blockedReason] = await Promise.all([readSetupState(), readAppSlug(), service.blockedReason()]);
  const canConnect = blockedReason === null
    && resolveRequestCredential(request)?.kind === 'root-session'
    && isTrustedLocalCaller(request);
  // Someone looks at an App that waits for its installation, so look for that now.
  if (state === 'created') service.watchInstallation();
  const { check, missingSince } = gitHubAppCheckSnapshot();
  const slug = storedSlug ?? check?.slug ?? null;
  return {
    state,
    slug,
    installUrl: slug === null ? null : installUrlFor(slug),
    canConnect,
    blockedReason,
    owners: canConnect ? await collectGitHubIdentities().then(ownerChoices).catch(() => USER_ONLY) : [],
    connect: service.view(canConnect),
    requirements: gitHubAppRequirements(),
    check,
    missingSince,
  };
}

/** The mutation guard, then root credentials: an agent, a device or a member never gets further. */
function refuseUnlessRoot(request: HttpServerRequest.HttpServerRequest): HttpServerResponse.HttpServerResponse | null {
  const refused = rejectUnsafeDashboardMutationRequest(request);
  if (refused) return refused;
  const kind = resolveRequestCredential(request)?.kind;
  if (kind === 'root-session' || kind === 'internal-token') return null;
  return jsonResponse({ error: 'Only this machine can manage its GitHub App.' }, { status: 403, headers: NO_STORE });
}

/** `{ kind: 'user' }` or `{ kind: 'organization', login }`; null for anything else. */
function readOwner(text: string): AppOwner | null {
  let body: { kind?: unknown; login?: unknown } | null;
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return null;
  }
  const login = body?.login ?? null;
  if (login !== null && typeof login !== 'string') return null;
  if (body?.kind === 'user') return { kind: 'user', login };
  return body?.kind === 'organization' && login !== null ? { kind: 'organization', login } : null;
}

const viewRoute = HttpRouter.add(
  'GET',
  '/api/github/app',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = rejectUnauthorizedDashboardRequest(request);
    if (refused) return refused;
    return jsonResponse(yield* Effect.promise(() => readView(request)), { headers: NO_STORE });
  })),
);

const connectRoute = HttpRouter.add(
  'POST',
  '/api/github/app/connect',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseUnlessRoot(request);
    if (refused) return refused;
    if (!isTrustedLocalCaller(request)) {
      return jsonResponse(
        { error: 'Connect GitHub from a browser on this machine; GitHub returns to localhost.' },
        { status: 403, headers: NO_STORE },
      );
    }
    const owner = readOwner(yield* request.text);
    if (owner === null) return jsonResponse({ error: 'Choose your account or an organization.' }, { status: 400, headers: NO_STORE });
    const result = yield* Effect.promise(async () => gitHubAppConnectService().begin(
      owner.kind === 'user' && owner.login === null ? { kind: 'user', login: await getGitHubLogin() } : owner,
    ));
    if (!result.ok) return jsonResponse({ error: result.error }, { status: result.status, headers: NO_STORE });
    return jsonResponse({ startUrl: result.startUrl }, { headers: NO_STORE });
  })),
);

const checkRoute = HttpRouter.add(
  'POST',
  '/api/github/app/check',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseUnlessRoot(request);
    if (refused) return refused;
    const view = yield* Effect.promise(async () => {
      await runGitHubAppCheck();
      return readView(request);
    });
    return jsonResponse(view, { headers: NO_STORE });
  })),
);

export const githubAppRouteLayer = Layer.mergeAll(viewRoute, connectRoute, checkRoute);
