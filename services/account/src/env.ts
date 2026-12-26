/**
 * Env, Deps and configuration for the account service (PRD PAN-4293 §7.4, D-23).
 *
 * Every secret is a Worker secret set by the operator (docs/ACCOUNT-SERVICE.md "Deploy"); PUBLIC_BASE_URL and SHARE_BASE_URL are committed vars.
 * No value has a hardcoded default: missing required values make every route except /healthz return 503.
 */

/** A hosted Worker that stores user data and must delete it on account deletion (D-16). */
export interface AccountDataHolder {
  deleteAccountData(userId: string): Promise<{ deleted: true }>;
}

export interface Env {
  DB: D1Database;
  PUBLIC_BASE_URL?: string;
  /** Optional: the share Worker's origin whose `/auth/callback` is a PKCE redirect (PAN-4481). */
  SHARE_BASE_URL?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  OWNER_GITHUB_ID?: string;
  /**
   * Optional data-holder service binding; PAN-4297 binds the vault's RPC entrypoint here.
   * Typed structurally: `Service<T>` requires the entrypoint class, which lives in the vault Worker.
   */
  VAULT?: AccountDataHolder;
  /**
   * Cross-script binding to overdeck-connect's AccountDirectory (PAN-4959 D-2).
   * Absent in tests and local dev: the page shows machines as unavailable.
   */
  DIRECTORY?: DurableObjectNamespace;
  /** Billing (PAN-4294 D-3): all optional; billing is off unless `parseBillingConfig` accepts every value. Secret. */
  CREEM_API_KEY?: string;
  /** Secret: the Creem webhook signing secret. */
  CREEM_WEBHOOK_SECRET?: string;
  /** Var: `https://api.creem.io` (live) or `https://test-api.creem.io` (test mode). */
  CREEM_API_BASE?: string;
  /** Var: JSON object mapping each of the six product keys to a Creem product id. */
  CREEM_PRODUCTS?: string;
  /** Var, optional: ISO 8601 date-time when the founding price ends; unset means no date limit yet. */
  FOUNDING_ENDS_AT?: string;
  /** Var, optional (PAN-5455): "open" lets any GitHub account sign up for a Free account; unset or "invite" keeps the allowlist. */
  SIGNUP_MODE?: string;
  /** Secret, optional (PAN-5490): 32 random bytes, standard base64; signs MCP relay tickets. The relay holds the same value. */
  MCP_RELAY_TICKET_KEY?: string;
  /** Secret, optional (PAN-5495): a Google Cloud service-account JSON key with the Public CA External Account Key Creator role; mints Google Trust Services EAB keys for the MCP relay fallback CA. */
  GTS_SERVICE_ACCOUNT_JSON?: string;
  /** Var (PAN-6242): the gateway origin, https://mcp.overdeck.ai. Its /oauth/account-callback is the only gateway redirect. */
  MCP_GATEWAY_BASE_URL?: string;
  /** Secret, optional (PAN-6242): 32 random bytes, standard base64; the relay sends it as a bearer. The relay holds the same value. */
  MCP_GATEWAY_SECRET?: string;
  /** Var (PAN-6957): the connect origin, https://connect.overdeck.ai. Its /i/<provider>/owner URLs are the only owner-check redirects. */
  CONNECT_BASE_URL?: string;
}

/** Time and outbound HTTP are injected so tests control both without waiting (D-24). */
export interface Deps {
  now(): number;
  fetch: typeof fetch;
}

export const productionDeps: Deps = {
  now: () => Date.now(),
  fetch: (input, init) => globalThis.fetch(input, init),
};

export interface Config {
  /** No trailing slash. */
  publicBaseUrl: string;
  githubClientId: string;
  githubClientSecret: string;
  /** null when unset or non-numeric: the admin screen is disabled and the owner bypass is off. */
  ownerGithubId: number | null;
  /** No trailing slash; null when unset: the share redirect is refused. */
  shareBaseUrl: string | null;
  /** PAN-5455 D-3: 'invite' unless SIGNUP_MODE is exactly "open" (trimmed, any case). */
  signupMode: SignupMode;
  /** The raw SIGNUP_MODE when it was set to something other than invite/open; the admin screen warns. */
  signupModeUnknown: string | null;
}

export type SignupMode = 'invite' | 'open';

/** D-3: fails closed; an unknown value never makes the service unconfigured. */
export function parseSignupMode(raw: string | undefined): { mode: SignupMode; unknown: string | null } {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'open') return { mode: 'open', unknown: null };
  if (value === '' || value === 'invite') return { mode: 'invite', unknown: null };
  return { mode: 'invite', unknown: (raw ?? '').trim() };
}

export type ConfigResult = { ok: true; config: Config } | { ok: false; missing: string[] };

const REQUIRED = ['PUBLIC_BASE_URL', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'] as const;

function present(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

export function parseConfig(env: Env): ConfigResult {
  const missing = REQUIRED.filter((name) => !present(env[name]));
  if (missing.length > 0) return { ok: false, missing: [...missing] };
  const owner = env.OWNER_GITHUB_ID?.trim() ?? '';
  const ownerGithubId = /^[0-9]+$/.test(owner) ? Number(owner) : null;
  const shareBaseUrl = present(env.SHARE_BASE_URL) ? env.SHARE_BASE_URL.trim().replace(/\/+$/, '') : null;
  const signup = parseSignupMode(env.SIGNUP_MODE);
  return {
    ok: true,
    config: {
      publicBaseUrl: (env.PUBLIC_BASE_URL as string).trim().replace(/\/+$/, ''),
      githubClientId: (env.GITHUB_CLIENT_ID as string).trim(),
      githubClientSecret: env.GITHUB_CLIENT_SECRET as string,
      ownerGithubId,
      shareBaseUrl,
      signupMode: signup.mode,
      signupModeUnknown: signup.unknown,
    },
  };
}

/** Per-request context handed to every handler (§7.1). */
export interface RequestContext {
  env: Env;
  config: Config;
  ctx: ExecutionContext;
  deps: Deps;
  params: Record<string, string>;
  /** `CF-Connecting-IP` or 'unknown'; hashed before it is ever stored (D-12). */
  clientIp: string;
}

export type Handler = (req: Request, rc: RequestContext) => Promise<Response>;

/**
 * Context for a service-binding (RPC) call, which has no HTTP request. Throws when the Worker is not
 * configured so the caller sees the misconfiguration instead of a silent `invalid_token`.
 */
export function rpcContext(env: Env, ctx: ExecutionContext, deps: Deps): RequestContext {
  const parsed = parseConfig(env);
  if (!parsed.ok) throw new Error(`account service not configured: missing ${parsed.missing.join(', ')}`);
  return { env, config: parsed.config, ctx, deps, params: {}, clientIp: 'rpc' };
}
