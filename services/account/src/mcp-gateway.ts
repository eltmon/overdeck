/**
 * Sign-in for the shared MCP address mcp.overdeck.ai (PAN-6242; PRD PAN-6240 D-9, D-10).
 *
 * GET /auth/mcp-gateway is the gateway's sign-in start. It accepts only the gateway's own callback, a client state
 * and an S256 challenge, then runs the GitHub leg with purpose 'mcp-gateway' and scope `read:user user:email`.
 * After the admission gate allows the identity, the handler reads the primary verified email and stores a
 * single-use, 5-minute gateway code (only its SHA-256), then sends the browser back to the gateway with the code.
 * The gateway redeems it at POST /v1/mcp-gateway/identity (mcp-gateway-identity.ts).
 *
 * This flow creates no device row and no device token: the gateway is not a device.
 */
import { decodeRelayTicketKey } from '../../../packages/contracts/src/mcp-relay.ts';
import { randomHex, sha256Hex } from './crypto.ts';
import type { Env, Handler, RequestContext } from './env.ts';
import { GITHUB_GATEWAY_SCOPE, noreplyEmail, type GitHubIdentity } from './github.ts';
import type { GitHubSession } from './github-callback.ts';
import { json, redirect } from './http.ts';
import { errorPage } from './pages.ts';
import { CODE_CHALLENGE_RE } from './pkce.ts';
import { resolveSignIn, startGitHubLeg, type Payload } from './sign-in.ts';

export const GATEWAY_CODE_TTL_MS = 300_000;
export const MAX_GATEWAY_STATE = 500;
export const GATEWAY_CALLBACK_PATH = '/oauth/account-callback';

export interface McpGatewayConfig {
  /** The gateway origin, e.g. https://mcp.overdeck.ai. */
  baseUrl: string;
  /** `<baseUrl>/oauth/account-callback`: the only redirect the start route accepts. */
  callbackUrl: string;
  /** The trimmed shared secret the relay sends as a bearer. */
  secret: string;
}

/** A-7: an https origin with no path, query, fragment or credentials, and a 32-byte standard-base64 secret; else null. */
export function parseMcpGatewayConfig(env: Env): McpGatewayConfig | null {
  const rawBase = (env.MCP_GATEWAY_BASE_URL ?? '').trim();
  const secret = (env.MCP_GATEWAY_SECRET ?? '').trim();
  if (rawBase === '' || secret === '') return null;
  let url: URL;
  try {
    url = new URL(rawBase);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') return null;
  if (decodeRelayTicketKey(secret) === null) return null;
  return { baseUrl: url.origin, callbackUrl: `${url.origin}${GATEWAY_CALLBACK_PATH}`, secret };
}

export const NOT_CONFIGURED = { error: 'mcp_gateway_not_configured' } as const;

function invalidParam(param: string): Response {
  return errorPage(400, `The sign-in request has an invalid or missing ${param} parameter. Start again from your app.`, 'Invalid sign-in request');
}

function validState(state: string): boolean {
  return state.length >= 1 && state.length <= MAX_GATEWAY_STATE;
}

/** GET /auth/mcp-gateway */
export const start: Handler = async (req, rc) => {
  const config = parseMcpGatewayConfig(rc.env);
  if (!config) return json(NOT_CONFIGURED, 503);
  const params = new URL(req.url).searchParams;
  const redirectUri = params.get('redirect_uri') ?? '';
  if (redirectUri !== config.callbackUrl) return invalidParam('redirect_uri');
  const state = params.get('state') ?? '';
  if (!validState(state)) return invalidParam('state');
  const codeChallenge = params.get('code_challenge') ?? '';
  if (!CODE_CHALLENGE_RE.test(codeChallenge)) return invalidParam('code_challenge');
  if (params.get('code_challenge_method') !== 'S256') return invalidParam('code_challenge_method');
  return startGitHubLeg(rc, 'mcp-gateway', { redirectUri, clientState: state, codeChallenge }, GITHUB_GATEWAY_SCOPE);
};

interface GatewayParams {
  redirectUri: string;
  clientState: string;
  codeChallenge: string;
}

function readPayload(payload: Payload, config: McpGatewayConfig): GatewayParams | null {
  const { redirectUri, clientState, codeChallenge } = payload;
  if (typeof redirectUri !== 'string' || typeof clientState !== 'string' || typeof codeChallenge !== 'string') return null;
  if (redirectUri !== config.callbackUrl || !validState(clientState) || !CODE_CHALLENGE_RE.test(codeChallenge)) return null;
  return { redirectUri, clientState, codeChallenge };
}

function redirectWith(redirectUri: string, params: Record<string, string>): Response {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return redirect(url.toString(), 302);
}

function notAvailable(): Response {
  return errorPage(503, 'Sign-in through mcp.overdeck.ai is not available right now. Try again later.', 'Not available');
}

function malformed(): Response {
  return errorPage(400, 'This sign-in link is malformed. Start again from your app.', 'Invalid sign-in request');
}

/** GitHub leg continuation for purpose 'mcp-gateway'. The email is read only after admission (A-2). */
export async function onGitHubIdentity(rc: RequestContext, payload: Payload, identity: GitHubIdentity, github: GitHubSession): Promise<Response> {
  const config = parseMcpGatewayConfig(rc.env);
  if (!config) return notAvailable();
  const params = readPayload(payload, config);
  if (!params) return malformed();

  // A-4: the gateway leg is a browser PKCE code flow, so a refused attempt is recorded as 'pkce'.
  const resolution = await resolveSignIn(rc, identity, 'pkce');
  if (!resolution.allowed) {
    return redirectWith(params.redirectUri, { error: 'access_denied', error_description: resolution.reason, state: params.clientState });
  }

  const result = await github.primaryEmail();
  if (!result.ok) return errorPage(502, 'GitHub did not return your email address. Start again from your app.', 'GitHub sign-in failed');
  const email = result.email ?? noreplyEmail(identity);

  const code = `odgw_${randomHex(32)}`;
  await rc.env.DB.prepare(
    'INSERT INTO gateway_codes (code_hash, user_id, github_login, email, code_challenge, redirect_uri, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(await sha256Hex(code), resolution.userId, identity.login, email, params.codeChallenge, params.redirectUri, rc.deps.now() + GATEWAY_CODE_TTL_MS)
    .run();
  return redirectWith(params.redirectUri, { code, state: params.clientState });
}

/** The person cancelled on GitHub. */
export async function onGitHubDenied(rc: RequestContext, payload: Payload): Promise<Response> {
  const config = parseMcpGatewayConfig(rc.env);
  if (!config) return notAvailable();
  const params = readPayload(payload, config);
  if (!params) return malformed();
  return redirectWith(params.redirectUri, { error: 'access_denied', error_description: 'github_denied', state: params.clientState });
}
