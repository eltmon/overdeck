/**
 * Route table and request pipeline (PRD §7.2).
 *
 * Order per request: OPTIONS → 405; match path → 404; match method → 405 with Allow;
 * config gate → 503 for everything but /healthz (D-23); /admin* → 503 without OWNER_GITHUB_ID;
 * rate-limit bucket → 429 (D-12); body guard → 413 (D-28: 16 KiB, or the route's own limit); handler.
 *
 * Each work item adds its rows here and its handlers in its own module.
 */
import { decodeRelayTicketKey } from '../../../packages/contracts/src/mcp-relay.ts';
import type { Deps, Env, Handler, RequestContext } from './env.ts';
import { parseConfig } from './env.ts';
import { guardBody, json } from './http.ts';
import { parseGtsConfig } from './gts-eab.ts';
import { rateLimitedPage } from './pages.ts';
import { hit, type Bucket } from './rate-limit.ts';
import * as pkce from './pkce.ts';
import * as githubCallback from './github-callback.ts';
import * as tokenEndpoint from './token-endpoint.ts';
import * as deviceFlow from './device-flow.ts';
import * as api from './api.ts';
import * as deletion from './deletion.ts';
import * as mcpRelayApi from './mcp-relay-api.ts';
import * as mcpGateway from './mcp-gateway.ts';
import * as mcpGatewayIdentity from './mcp-gateway-identity.ts';
import * as connectInstall from './connect-install.ts';
import * as teamsApi from './teams-api.ts';
import * as adminScreen from './admin/screen.ts';
import * as adminSession from './admin/session.ts';
import * as adminBlocks from './admin/blocks.ts';
import * as adminPending from './admin/pending.ts';
import * as accountActions from './account-page/actions.ts';
import * as accountRemoveMachine from './account-page/remove-machine.ts';
import * as accountPage from './account-page/page.ts';
import * as accountSession from './account-page/session.ts';
import * as billingActions from './billing/actions.ts';
import { webhooksFailing } from './billing/health.ts';
import * as creemWebhook from './billing/webhook.ts';
import { WEBHOOK_MAX_BODY_BYTES } from './billing/webhook.ts';

interface Route {
  method: string;
  pattern: string;
  handler: Handler;
  bucket?: Bucket;
  /** Body limit for this route; every other route keeps MAX_BODY_BYTES (16 KiB). */
  maxBodyBytes?: number;
}

/**
 * GET /healthz: liveness plus whether the required configuration is present, whether MCP relay
 * tickets can be signed (MCP_RELAY_TICKET_KEY decodes to 32 bytes, PAN-5490 FR-11), and whether
 * GTS_SERVICE_ACCOUNT_JSON parses into a usable service account (gtsEab, PAN-5495 FR-3), and whether the mcp.overdeck.ai
 * gateway sign-in is on (mcpGateway: an https MCP_GATEWAY_BASE_URL origin and a 32-byte MCP_GATEWAY_SECRET, PAN-6242 FR-7);
 * reveals no value (FR-14).
 */
function healthz(env: Env): Response {
  return json({
    ok: true,
    configured: parseConfig(env).ok,
    mcpRelay: decodeRelayTicketKey(env.MCP_RELAY_TICKET_KEY) !== null,
    gtsEab: parseGtsConfig(env) !== null,
    mcpGateway: mcpGateway.parseMcpGatewayConfig(env) !== null,
  });
}

const ROUTES: Route[] = [
  { method: 'GET', pattern: '/healthz', handler: async (_req, rc) => healthz(rc.env) },
  // No bucket: a bucket writes a row per call, and the outside check only reads (PAN-7698 D-7).
  { method: 'GET', pattern: '/healthz/deletions', handler: async (_req, rc) => json({ ok: true, overdue: await deletion.hasOverdueDeletion(rc) }) },
  // The same: one boolean for the outside check, from the database only (PAN-8156 FR-9).
  { method: 'GET', pattern: '/healthz/billing', handler: async (_req, rc) => json({ ok: true, failing: await webhooksFailing(rc) }) },
  { method: 'GET', pattern: '/auth/start', handler: pkce.start, bucket: 'auth-start' },
  { method: 'POST', pattern: '/auth/confirm', handler: pkce.confirmSignIn, bucket: 'auth-confirm' },
  { method: 'GET', pattern: '/auth/mcp-gateway', handler: mcpGateway.start, bucket: 'auth-start' },
  { method: 'GET', pattern: '/auth/connect-install', handler: connectInstall.start, bucket: 'auth-start' },
  { method: 'GET', pattern: '/auth/github/callback', handler: githubCallback.handle, bucket: 'github-callback' },
  { method: 'POST', pattern: '/oauth/token', handler: tokenEndpoint.handle, bucket: 'token' },
  { method: 'POST', pattern: '/oauth/device/code', handler: deviceFlow.issueCode, bucket: 'device-code' },
  { method: 'GET', pattern: '/activate', handler: deviceFlow.activatePage },
  { method: 'POST', pattern: '/activate', handler: deviceFlow.activateSubmit, bucket: 'activate' },
  { method: 'POST', pattern: '/activate/confirm', handler: deviceFlow.activateConfirm, bucket: 'activate' },
  { method: 'POST', pattern: '/activate/machine', handler: deviceFlow.activateMachine, bucket: 'activate' },
  { method: 'POST', pattern: '/activate/continue', handler: deviceFlow.activateContinue, bucket: 'activate' },
  { method: 'GET', pattern: '/v1/me', handler: api.me },
  { method: 'GET', pattern: '/v1/devices', handler: api.listDevices },
  { method: 'PATCH', pattern: '/v1/devices/:id', handler: api.renameDevice },
  { method: 'DELETE', pattern: '/v1/devices/:id', handler: api.revokeDevice },
  { method: 'DELETE', pattern: '/v1/account', handler: deletion.requestDeletionHandler },
  // No bucket: the MCP relay routes count per device inside the handler, after authentication (PAN-5490 D-3).
  { method: 'POST', pattern: '/v1/mcp-hostname', handler: mcpRelayApi.claimHostnameHandler },
  { method: 'DELETE', pattern: '/v1/mcp-hostname', handler: mcpRelayApi.releaseHostnameHandler },
  { method: 'POST', pattern: '/v1/mcp-relay/ticket', handler: mcpRelayApi.issueTicketHandler },
  { method: 'POST', pattern: '/v1/mcp-relay/eab', handler: mcpRelayApi.issueEabHandler },
  // No bucket: only the relay calls it, with the shared secret (PAN-6242 A-10).
  { method: 'POST', pattern: '/v1/mcp-gateway/identity', handler: mcpGatewayIdentity.redeem },
  // PAN-2608: organizations, durable membership and invitations. No bucket (D-13).
  { method: 'POST', pattern: '/v1/orgs', handler: teamsApi.createOrg },
  { method: 'GET', pattern: '/v1/orgs', handler: teamsApi.listOrgs },
  { method: 'GET', pattern: '/v1/orgs/:orgId', handler: teamsApi.getOrg },
  { method: 'POST', pattern: '/v1/orgs/:orgId/projects', handler: teamsApi.registerProject },
  { method: 'GET', pattern: '/v1/orgs/:orgId/membership', handler: teamsApi.membership },
  { method: 'POST', pattern: '/v1/orgs/:orgId/invitations', handler: teamsApi.createInvitation },
  { method: 'DELETE', pattern: '/v1/orgs/:orgId/invitations/:invitationId', handler: teamsApi.revokeInvitation },
  { method: 'POST', pattern: '/v1/invitations/accept', handler: teamsApi.acceptInvitation },
  { method: 'PATCH', pattern: '/v1/orgs/:orgId/members/:userId', handler: teamsApi.changeOrgRole },
  { method: 'DELETE', pattern: '/v1/orgs/:orgId/members/:userId', handler: teamsApi.removeMember },
  { method: 'PUT', pattern: '/v1/orgs/:orgId/members/:userId/access', handler: teamsApi.setAccess },
  { method: 'GET', pattern: '/v1/orgs/:orgId/events', handler: teamsApi.listEvents },
  { method: 'GET', pattern: '/admin', handler: adminScreen.page },
  { method: 'POST', pattern: '/admin/login', handler: adminSession.login, bucket: 'admin-login' },
  { method: 'POST', pattern: '/admin/logout', handler: adminSession.logout },
  { method: 'POST', pattern: '/admin/grants', handler: adminScreen.addGrant },
  { method: 'POST', pattern: '/admin/grants/:githubId/revoke', handler: adminScreen.revokeGrant },
  { method: 'POST', pattern: '/admin/subscriptions/:subscriptionId/end', handler: adminScreen.endPlan },
  { method: 'POST', pattern: '/admin/pending/:githubId/allow', handler: adminPending.allow },
  { method: 'POST', pattern: '/admin/blocks', handler: adminBlocks.block },
  { method: 'POST', pattern: '/admin/blocks/:githubId/unblock', handler: adminBlocks.unblock },
  { method: 'GET', pattern: '/account', handler: accountPage.page },
  { method: 'POST', pattern: '/account/login', handler: accountSession.login, bucket: 'account-login' },
  { method: 'POST', pattern: '/account/logout', handler: accountSession.logout, bucket: 'account-action' },
  { method: 'POST', pattern: '/account/machines/:environmentId/remove', handler: accountRemoveMachine.removeMachine, bucket: 'account-action' },
  { method: 'POST', pattern: '/account/machines/:environmentId/remove/confirm', handler: accountRemoveMachine.confirmRemoveMachine, bucket: 'account-action' },
  { method: 'POST', pattern: '/account/devices/:deviceId/revoke', handler: accountActions.revokeAccountDevice, bucket: 'account-action' },
  { method: 'POST', pattern: '/account/delete', handler: accountActions.deleteAccount, bucket: 'account-action' },
  { method: 'POST', pattern: '/account/delete/confirm', handler: accountActions.confirmDeleteAccount, bucket: 'account-action' },
  { method: 'POST', pattern: '/account/billing/checkout', handler: billingActions.checkout, bucket: 'billing-action' },
  { method: 'POST', pattern: '/account/billing/relay', handler: billingActions.relay, bucket: 'billing-action' },
  { method: 'POST', pattern: '/account/billing/portal', handler: billingActions.portal, bucket: 'billing-action' },
  // No bucket: Creem retries on its own schedule, and the signature check is the gate (PAN-4294 NFR-2).
  { method: 'POST', pattern: '/webhooks/creem', handler: creemWebhook.handle, maxBodyBytes: WEBHOOK_MAX_BODY_BYTES },
];

function matchPattern(pattern: string, pathname: string): Record<string, string> | null {
  const want = pattern.split('/');
  const got = pathname.split('/');
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const w = want[i] as string;
    const g = got[i] as string;
    if (w.startsWith(':')) {
      if (g === '') return null;
      try {
        params[w.slice(1)] = decodeURIComponent(g);
      } catch {
        return null; // malformed percent-encoding is simply not a known path
      }
    } else if (w !== g) {
      return null;
    }
  }
  return params;
}

function notConfigured(missing: string[]): Response {
  return json({ error: 'not_configured', missing }, 503);
}

function methodNotAllowed(allow: string[]): Response {
  return json({ error: 'method_not_allowed' }, 405, allow.length > 0 ? { Allow: allow.join(', ') } : undefined);
}

export async function handle(req: Request, env: Env, ctx: ExecutionContext, deps: Deps): Promise<Response> {
  const pathname = new URL(req.url).pathname;

  const candidates: Array<{ route: Route; params: Record<string, string> }> = [];
  for (const route of ROUTES) {
    const params = matchPattern(route.pattern, pathname);
    if (params) candidates.push({ route, params });
  }
  const allow = candidates.map((c) => c.route.method);

  if (req.method === 'OPTIONS') return methodNotAllowed(allow);
  if (candidates.length === 0) return json({ error: 'not_found' }, 404);
  const matched = candidates.find((c) => c.route.method === req.method);
  if (!matched) return methodNotAllowed(allow);

  if (matched.route.pattern === '/healthz') return healthz(env);

  const parsed = parseConfig(env);
  if (!parsed.ok) return notConfigured(parsed.missing);
  if (pathname.startsWith('/admin') && parsed.config.ownerGithubId === null) return notConfigured(['OWNER_GITHUB_ID']);

  const rc: RequestContext = {
    env,
    config: parsed.config,
    ctx,
    deps,
    params: matched.params,
    clientIp: clientIpOf(req),
  };

  const bucket = matched.route.bucket;
  if (bucket) {
    const verdict = await hit(rc, bucket);
    if (!verdict.ok) {
      const retryAfter = String(Math.max(1, Math.ceil(verdict.retryAfterS)));
      return pathname.startsWith('/oauth/')
        ? json({ error: 'rate_limited' }, 429, { 'Retry-After': retryAfter })
        : rateLimitedPage(verdict.retryAfterS);
    }
  }

  const guarded = await guardBody(req, matched.route.maxBodyBytes);
  if (!guarded.ok) return guarded.response;

  try {
    return await matched.route.handler(guarded.req, rc);
  } catch (error) {
    console.error('account-service: unhandled error', pathname, error instanceof Error ? error.message : error);
    return json({ error: 'internal_error' }, 500);
  }
}

function clientIpOf(req: Request): string {
  return req.headers.get('CF-Connecting-IP') ?? 'unknown';
}
