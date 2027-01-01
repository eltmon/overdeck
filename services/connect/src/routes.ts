/**
 * Route table and request pipeline for the connect service (PRD PAN-2356 WI-3).
 *
 * PAN-8329: the host picks the table first. The files host serves the shared files only, and no other host does.
 *
 * Order per request: match path → 404; match method → 405 with Allow; config gate → 503 for
 * everything but /healthz; handler.
 */
import { directoryToken, verifyIdentity } from './account.ts';
import type { Config, Deps, Env } from './env.ts';
import { filesBaseUrl, HDR_IDENTITY, INTERNAL, jiraInstallsOpen, parseConfig, parseGoogleChatConfig, parseLinearConfig, parseSlackConfig, parseTurnConfig } from './env.ts';
import { isWebSocketUpgrade, json, matchPattern, withSecurityHeaders } from './http.ts';
import { inboxIntake } from './inbox-intake.ts';
import { GOOGLE_CHAT_PATHS } from './integrations/google-chat-api.ts';
import { googleChatCallback, googleChatEvents, googleChatInstall } from './integrations/google-chat-routes.ts';
import { SHARED_FILE_PATHS, sharedFileDownload, sharedFilePage } from './integrations/google-chat-shared-file-routes.ts';
import { JIRA_PATHS } from './integrations/jira-api.ts';
import { OWNER_PATHS, ownerReturn } from './integrations/install-owner.ts';
import { jiraCallback, jiraInstall } from './integrations/jira-routes.ts';
import { linearCallback, linearIdentify, linearInstall, linearWebhook } from './integrations/linear-routes.ts';
import { SLACK_PATHS } from './integrations/slack-api.ts';
import { slackCallback, slackEvents, slackInstall, slackInteractivity } from './integrations/slack-routes.ts';
import { parsePushConfig } from './push/config.ts';

/** Per-request context handed to every handler. */
export interface RequestContext {
  env: Env;
  config: Config;
  deps: Deps;
  params: Record<string, string>;
}

export type Handler = (req: Request, rc: RequestContext) => Promise<Response>;

interface Route {
  method: string;
  pattern: string;
  handler: Handler;
}

/** GET /healthz: liveness, whether PUBLIC_BASE_URL is set, and whether TURN, APNs, FCM, Linear, Slack, new Jira sign-ins and Google Chat are available; reveals no value. */
function healthz(env: Env): Response {
  const push = parsePushConfig(env);
  return json({ ok: true, configured: parseConfig(env).ok, turn: parseTurnConfig(env) !== null, apns: push.apns !== null, fcm: push.fcm !== null, linear: parseLinearConfig(env) !== null, slack: parseSlackConfig(env) !== null, jira: jiraInstallsOpen(env), googleChat: parseGoogleChatConfig(env) !== null });
}

/** The account's Durable Object stub, named by the account user id (D-2356-2). */
export function directoryStub(env: Env, userId: string): DurableObjectStub {
  return env.DIRECTORY.get(env.DIRECTORY.idFromName(userId));
}

/**
 * GET /v1/directory: a machine's or phone's directory socket, authorised by its device token from
 * `Authorization` (machines) or the `overdeck.bearer.<token>` subprotocol (phones, PAN-4829). The
 * verified identity reaches the Durable Object in `X-Connect-Identity`; the token never does.
 * Anything but 101 is passed back as is.
 */
const directorySocket: Handler = async (req, rc) => {
  if (!isWebSocketUpgrade(req)) return json({ error: 'upgrade_required' }, 426, { Upgrade: 'websocket' });
  const { authorization, protocol } = directoryToken(req.headers);
  const verified = await verifyIdentity(rc.env, authorization);
  if (!verified.ok) return json({ error: verified.error }, verified.status);
  const identity = verified.identity;

  if (rc.env.CONNECT_LIMIT) {
    const { success } = await rc.env.CONNECT_LIMIT.limit({ key: identity.deviceId });
    if (!success) return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });
  }

  const res = await directoryStub(rc.env, identity.userId).fetch('https://directory' + INTERNAL.socket, {
    headers: { Upgrade: 'websocket', [HDR_IDENTITY]: JSON.stringify(identity) },
  });
  // A browser drops a socket whose server did not choose its offered subprotocol (D-3).
  if (protocol === null || res.status !== 101 || !res.webSocket) return res;
  return new Response(null, { status: 101, webSocket: res.webSocket, headers: { 'Sec-WebSocket-Protocol': protocol } });
};

const ROUTES: Route[] = [
  { method: 'GET', pattern: '/healthz', handler: async (_req, rc) => healthz(rc.env) },
  { method: 'GET', pattern: '/v1/directory', handler: directorySocket },
  { method: 'POST', pattern: '/h/:id', handler: inboxIntake },
  // PAN-6140: the Linear install flow (integrations/linear-routes.ts).
  { method: 'GET', pattern: '/i/linear/install', handler: linearInstall },
  { method: 'GET', pattern: '/i/linear/identify', handler: linearIdentify },
  { method: 'GET', pattern: '/i/linear/callback', handler: linearCallback },
  { method: 'POST', pattern: '/i/linear/webhook', handler: linearWebhook },
  // PAN-6141: the Slack app (integrations/slack-routes.ts).
  { method: 'GET', pattern: SLACK_PATHS.install, handler: slackInstall },
  { method: 'GET', pattern: SLACK_PATHS.callback, handler: slackCallback },
  { method: 'POST', pattern: SLACK_PATHS.events, handler: slackEvents },
  { method: 'POST', pattern: SLACK_PATHS.interactivity, handler: slackInteractivity },
  // PAN-6924: the Jira sign-in (integrations/jira-routes.ts). Jira sends no webhooks here.
  { method: 'GET', pattern: JIRA_PATHS.install, handler: jiraInstall },
  { method: 'GET', pattern: JIRA_PATHS.callback, handler: jiraCallback },
  // PAN-7672: the Google Chat app (integrations/google-chat-routes.ts).
  { method: 'GET', pattern: GOOGLE_CHAT_PATHS.install, handler: googleChatInstall },
  { method: 'GET', pattern: GOOGLE_CHAT_PATHS.callback, handler: googleChatCallback },
  { method: 'POST', pattern: GOOGLE_CHAT_PATHS.events, handler: googleChatEvents },
  // PAN-6957: the owner check's return from account.overdeck.ai (integrations/install-owner.ts).
  { method: 'GET', pattern: OWNER_PATHS.linear, handler: ownerReturn('linear') },
  { method: 'GET', pattern: OWNER_PATHS.slack, handler: ownerReturn('slack') },
  { method: 'GET', pattern: OWNER_PATHS.jira, handler: ownerReturn('jira') },
  { method: 'GET', pattern: OWNER_PATHS['google-chat'], handler: ownerReturn('google-chat') },
];

/** PAN-8329: the only routes of FILES_BASE_URL. */
const FILE_ROUTES: Route[] = [
  { method: 'GET', pattern: SHARED_FILE_PATHS.page, handler: sharedFilePage },
  { method: 'GET', pattern: SHARED_FILE_PATHS.file, handler: sharedFileDownload },
];

function methodNotAllowed(allow: string[]): Response {
  return json({ error: 'method_not_allowed' }, 405, { Allow: allow.join(', ') });
}

/** The files host has its two routes over https, and nothing over plain http or on another port. */
function routesFor({ origin, hostname }: URL, env: Env): readonly Route[] {
  const files = filesBaseUrl(env);
  if (files === null || hostname !== new URL(files).hostname) return ROUTES;
  return origin === files ? FILE_ROUTES : [];
}

export async function handle(req: Request, env: Env, deps: Deps): Promise<Response> {
  const url = new URL(req.url);
  const { pathname } = url;

  const candidates: Array<{ route: Route; params: Record<string, string> }> = [];
  for (const route of routesFor(url, env)) {
    const params = matchPattern(route.pattern, pathname);
    if (params) candidates.push({ route, params });
  }
  if (candidates.length === 0) return json({ error: 'not_found' }, 404);
  const matched = candidates.find((c) => c.route.method === req.method);
  if (!matched) return methodNotAllowed(candidates.map((c) => c.route.method));

  if (matched.route.pattern === '/healthz') return healthz(env);

  const parsed = parseConfig(env);
  if (!parsed.ok) return json({ error: 'not_configured', missing: parsed.missing }, 503);

  const rc: RequestContext = { env, config: parsed.config, deps, params: matched.params };
  try {
    return withSecurityHeaders(await matched.route.handler(req, rc));
  } catch (error) {
    // PAN-5701: the route pattern and the error type only: an inbox path carries its secret, and a message can too.
    console.error('connect-service: unhandled error', matched.route.pattern, error instanceof Error ? error.name : typeof error);
    return json({ error: 'internal_error' }, 500);
  }
}
