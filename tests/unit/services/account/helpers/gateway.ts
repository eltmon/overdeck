/**
 * Shared setup for the mcp.overdeck.ai gateway sign-in tests (PAN-6242): a configured env, the GitHub mock,
 * and one full sign-in through GET /auth/mcp-gateway and the GitHub callback.
 */
import type { Env } from '../../../../../services/account/src/env.ts';
import type { GitHubIdentity } from '../../../../../services/account/src/github.ts';
import { githubMock, type GitHubMock, type GitHubMockOptions } from './github-mock.ts';
import { call, makeDeps, makeEnv, TEST_OWNER_GITHUB_ID, type TestDeps } from './harness.ts';

export const GATEWAY_BASE = 'https://gateway.test';
export const GATEWAY_CALLBACK = `${GATEWAY_BASE}/oauth/account-callback`;
/** 32 bytes, standard base64: a valid MCP_GATEWAY_SECRET. */
export const GATEWAY_SECRET = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
// RFC 7636 appendix B vector.
export const GATEWAY_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
export const GATEWAY_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
export const GATEWAY_STATE = '0123456789abcdef0123456789abcdef';
export const OWNER: GitHubIdentity = { githubId: TEST_OWNER_GITHUB_ID, login: 'owner' };
export const PRIMARY_EMAILS: GitHubMockOptions['emails'] = {
  status: 200,
  body: [
    { email: 'other@example.test', primary: false, verified: true },
    { email: 'me@example.test', primary: true, verified: true },
  ],
};

export interface GatewaySetup {
  env: Env;
  deps: TestDeps;
  gh: GitHubMock;
}

export function gatewaySetup(mock: GitHubMockOptions = {}, envOverrides: Partial<Env> = {}): GatewaySetup {
  const env = makeEnv({ MCP_GATEWAY_BASE_URL: GATEWAY_BASE, MCP_GATEWAY_SECRET: GATEWAY_SECRET, ...envOverrides });
  const gh = githubMock({ identity: OWNER, emails: PRIMARY_EMAILS, ...mock });
  const deps = makeDeps({ now: Date.UTC(2026, 11, 7, 12), fetch: gh.fetch });
  return { env, deps, gh };
}

export function gatewayStartPath(overrides: Record<string, string | null> = {}): string {
  const params: Record<string, string | null> = {
    redirect_uri: GATEWAY_CALLBACK,
    state: GATEWAY_STATE,
    code_challenge: GATEWAY_CHALLENGE,
    code_challenge_method: 'S256',
    ...overrides,
  };
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null) q.set(k, v);
  return `/auth/mcp-gateway?${q.toString()}`;
}

/** GET /auth/mcp-gateway, then the GitHub callback (`query` defaults to a granted code). Returns the callback response. */
export async function gatewaySignIn(s: GatewaySetup, query: Record<string, string> = { code: 'gh-code' }, startPath = gatewayStartPath()): Promise<Response> {
  const start = await call('GET', startPath, { env: s.env, deps: s.deps, ip: '192.0.2.1' });
  if (start.status !== 302) throw new Error(`gateway start answered ${start.status}`);
  const state = /__Host-od_state=([0-9a-f]{64});/.exec(start.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
  const q = new URLSearchParams({ ...query, state });
  return call('GET', `/auth/github/callback?${q.toString()}`, { env: s.env, deps: s.deps, ip: '192.0.2.1', headers: { Cookie: `__Host-od_state=${state}` } });
}
