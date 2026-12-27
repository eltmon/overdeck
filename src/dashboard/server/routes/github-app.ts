/**
 * The user's GitHub App: view, guided setup and check (PAN-6896 WI-12, WI-13).
 *
 * - `GET /api/github/app` is the data of Settings → GitHub and of the Needs-you item. A paired
 *   phone reads it too. Only a root session on this machine gets `canConnect` and the start link,
 *   because the link holds the one-time state value and GitHub returns to localhost (D-4).
 * - `POST /api/github/app/connect` opens the setup: mutation guard, then root credentials, then a
 *   trusted local request.
 * - `POST /api/github/app/check` compares the App with the list now.
 * - `GET /oauth/github-app/start` posts the manifest to GitHub, and `GET /oauth/github-app/callback`
 *   is where GitHub returns. Both sit outside `/api/` and answer 404 unless the browser is on this
 *   machine and reached the dashboard directly. The state value is what authorizes them (D-4).
 *
 * No answer carries the App's key, its webhook secret or a manifest code (NFR-1).
 */
import { randomBytes } from 'node:crypto';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import type { GitHubAppOwnerChoice, GitHubAppView } from '@overdeck/contracts';

import { gitHubAppRequirements } from '../../../lib/github-app-check.js';
import { readAppSlug, readSetupState } from '../../../lib/github-app-credential-store.js';
import { ownerChoices, type AppOwner } from '../../../lib/github-app-manifest.js';
import { getGitHubLogin } from '../../../lib/github-quota/identity.js';
import { collectGitHubIdentities } from '../../../lib/github-repo-identity.js';
import { escapeHtml } from '../../../lib/mcp/oauth-flow.js';
import { jsonResponse } from '../http-helpers.js';
import { publicIngressOf } from '../public-ingress.js';
import { gitHubAppCheckSnapshot, runGitHubAppCheck } from '../services/github-app-check-service.js';
import { servedPageAnswer } from '../services/page-status-wake.js';
import { CALLBACK_PATH, gitHubAppConnectService, installUrlFor, START_PATH, type CallbackResult } from '../services/github-app-connect.js';
import {
  hasProxyForwardingHeader,
  isLoopbackPeer,
  isTrustedLocalCaller,
  rejectUnauthorizedDashboardRequest,
  rejectUnsafeDashboardMutationRequest,
  resolveRequestCredential,
} from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import type { HeaderMap } from './origin-validation.js';

const NO_STORE = { 'Cache-Control': 'no-store' };
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'";
const CONNECT_AGAIN = 'Go back to Overdeck and connect GitHub again.';
const STRANDED_APP = 'If GitHub created an App, delete it at https://github.com/settings/apps or in your organization\'s settings, then connect again.';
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

/** Why `readConnectRequest` refused: which part of the body was wrong. */
type ConnectRequestProblem = 'owner' | 'optional';

/** `{ owner, optional }`: owner is `{ kind: 'user' }` or `{ kind: 'organization', login }`; a missing `optional` is `[]`. */
function readConnectRequest(text: string): { owner: AppOwner; optional: string[] } | ConnectRequestProblem {
  let body: { kind?: unknown; login?: unknown; optional?: unknown } | null;
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return 'owner';
  }
  const login = body?.login ?? null;
  if (login !== null && typeof login !== 'string') return 'owner';
  const owner: AppOwner | null = body?.kind === 'user'
    ? { kind: 'user', login }
    : body?.kind === 'organization' && login !== null ? { kind: 'organization', login } : null;
  if (owner === null) return 'owner';
  const rawOptional = body?.optional;
  const optional = rawOptional === undefined ? [] : rawOptional;
  if (!Array.isArray(optional) || optional.some((id) => typeof id !== 'string')) return 'optional';
  return { owner, optional };
}

const CONNECT_REQUEST_ERRORS: Record<ConnectRequestProblem, string> = {
  owner: 'Choose your account or an organization.',
  optional: 'optional must be a list of optional permission or event ids.',
};

const viewRoute = HttpRouter.add(
  'GET',
  '/api/github/app',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = rejectUnauthorizedDashboardRequest(request);
    if (refused) return refused;
    const at = Date.now();
    // Taken before the view: a check that ends meanwhile then counts as a change.
    const checked = gitHubAppCheckSnapshot();
    const view = yield* Effect.promise(() => readView(request));
    servedPageAnswer('githubApp', () => checked, at);
    return jsonResponse(view, { headers: NO_STORE });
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
    const parsed = readConnectRequest(yield* request.text);
    if (typeof parsed === 'string') return jsonResponse({ error: CONNECT_REQUEST_ERRORS[parsed] }, { status: 400, headers: NO_STORE });
    const { owner, optional } = parsed;
    const result = yield* Effect.promise(async () => gitHubAppConnectService().begin(
      owner.kind === 'user' && owner.login === null ? { kind: 'user', login: await getGitHubLogin() } : owner,
      optional,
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

function page(title: string, body: string, status: number, csp = PAGE_CSP): HttpServerResponse.HttpServerResponse {
  const html =
    `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
    '<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}</style>' +
    `</head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
  return HttpServerResponse.text(html, {
    status,
    contentType: 'text/html; charset=utf-8',
    headers: { ...NO_STORE, 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': csp },
  });
}

const paragraph = (text: string): string => `<p>${escapeHtml(text)}</p>`;
const link = (url: string, text: string): string => `<p><a href="${escapeHtml(url)}">${escapeHtml(text)}</a></p>`;

/** `stranded`: the request carried a code, so GitHub has already created an App. */
function expiredPage(stranded: boolean): HttpServerResponse.HttpServerResponse {
  return page(
    'Setup link expired',
    paragraph(`This setup link expired or was already used. ${CONNECT_AGAIN}`) + (stranded ? paragraph(STRANDED_APP) : ''),
    400,
  );
}

function callbackPage(result: CallbackResult, hasCode: boolean): HttpServerResponse.HttpServerResponse {
  switch (result.kind) {
    case 'succeeded':
      return page(
        'GitHub App created',
        paragraph(`Overdeck saved ${result.slug} on this machine. One step is left: choose the repositories it may use.`)
          + link(result.installUrl, 'Install it on your repositories'),
        200,
      );
    case 'failed':
      return page(
        'GitHub setup did not finish',
        paragraph(result.message)
          + (result.deleteUrl === null ? '' : paragraph('GitHub has already created the App. Delete it before you connect again.') + link(result.deleteUrl, 'Delete the App on GitHub'))
          + paragraph(CONNECT_AGAIN),
        200,
      );
    case 'expired':
      return expiredPage(hasCode);
  }
}

/** A browser on this machine that reached the dashboard directly. */
function isDirectLocalBrowser(request: HttpServerRequest.HttpServerRequest): boolean {
  return isLoopbackPeer(request) && !hasProxyForwardingHeader(request.headers as HeaderMap) && publicIngressOf(request) === null;
}

const queryOf = (request: HttpServerRequest.HttpServerRequest): URLSearchParams => new URL(request.url, 'http://local').searchParams;

const startRoute = HttpRouter.add(
  'GET',
  START_PATH,
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!isDirectLocalBrowser(request)) return jsonResponse({ error: 'not found' }, { status: 404 });
    const form = gitHubAppConnectService().startPage(queryOf(request).get('state') ?? '');
    if (form === null) return expiredPage(false);
    const nonce = randomBytes(16).toString('base64');
    return page(
      'Connect GitHub',
      paragraph('GitHub shows the new App next. You can change its name there, then create it.')
        + `<form method="post" action="${escapeHtml(form.action)}">`
        + `<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(form.manifest))}">`
        + '<button type="submit">Continue to GitHub</button></form>'
        + `<script nonce="${nonce}">document.forms[0].submit()</script>`,
      200,
      `${PAGE_CSP}; script-src 'nonce-${nonce}'; form-action https://github.com`,
    );
  })),
);

const callbackRoute = HttpRouter.add(
  'GET',
  CALLBACK_PATH,
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!isDirectLocalBrowser(request)) return jsonResponse({ error: 'not found' }, { status: 404 });
    const query = queryOf(request);
    const result = yield* Effect.promise(() => gitHubAppConnectService().complete(query));
    return callbackPage(result, Boolean(query.get('code')));
  })),
);

export const githubAppRouteLayer = Layer.mergeAll(viewRoute, connectRoute, checkRoute, startRoute, callbackRoute);
