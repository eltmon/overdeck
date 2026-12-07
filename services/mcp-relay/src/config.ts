// PAN-5491 (PAN-5058 S-B, D-17): relay configuration from the environment.
// Every problem names the variable and the rule, never the supplied value, so
// a misconfigured MCP_RELAY_TICKET_KEY cannot leak into a deploy log (NFR-8).
// PAN-6243 WI-2: the MCP_GATEWAY_* variables configure the shared-address
// gateway; with MCP_GATEWAY_HOSTNAME unset the gateway is off and the other
// gateway variables are not read (G-18).

import {
  RELAY_CONTROL_HOST,
  RELAY_HOSTNAME_RE,
  decodeRelayTicketKey,
} from '../../../packages/contracts/src/mcp-relay.ts';

export const LETS_ENCRYPT_DIRECTORY_URL = 'https://acme-v02.api.letsencrypt.org/directory';
export const DEFAULT_GATEWAY_ACCOUNT_URL = 'https://account.overdeck.ai';

export interface ReviewLoginConfig {
  readonly username: string;
  /** 64 lowercase hex. */
  readonly passwordSha256: string;
  readonly userId: string;
  readonly email: string;
}

export interface GatewayConfig {
  readonly hostname: string;
  /** MCP_GATEWAY_KEY: the seal key. */
  readonly key: Uint8Array;
  /** MCP_GATEWAY_SECRET: sent to the account service as a bearer. */
  readonly secret: string;
  /** An https origin, no trailing slash. */
  readonly accountUrl: string;
  readonly openaiChallenge: string | null;
  readonly reviewLogin: ReviewLoginConfig | null;
}

export interface RelayConfig {
  readonly listenHost: string;
  readonly listenPort: number;
  readonly proxyProtocol: 'v2' | 'off';
  readonly dataDir: string;
  readonly acmeDirectoryUrl: string;
  readonly acmeEmail: string | null;
  readonly ticketKey: Uint8Array;
  readonly gateway: GatewayConfig | null;
}

export type ConfigResult =
  | { readonly ok: true; readonly config: RelayConfig }
  | { readonly ok: false; readonly problems: readonly string[] };

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

export function loadRelayConfig(env: Readonly<Record<string, string | undefined>>): ConfigResult {
  const problems: string[] = [];

  const listenHost = nonEmpty(env.MCP_RELAY_LISTEN_HOST) ?? '0.0.0.0';

  let listenPort = 8443;
  const portText = nonEmpty(env.MCP_RELAY_LISTEN_PORT);
  if (portText !== undefined) {
    const parsed = /^\d+$/.test(portText) ? Number(portText) : Number.NaN;
    // 0 asks the OS for a free port (tests and local runs).
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65_535) listenPort = parsed;
    else problems.push('MCP_RELAY_LISTEN_PORT must be an integer from 0 to 65535');
  }

  let proxyProtocol: 'v2' | 'off' = 'v2';
  const proxyText = nonEmpty(env.MCP_RELAY_PROXY_PROTOCOL);
  if (proxyText !== undefined) {
    if (proxyText === 'v2' || proxyText === 'off') proxyProtocol = proxyText;
    else problems.push('MCP_RELAY_PROXY_PROTOCOL must be v2 or off');
  }

  const dataDir = nonEmpty(env.MCP_RELAY_DATA_DIR) ?? '/data';

  let acmeDirectoryUrl = LETS_ENCRYPT_DIRECTORY_URL;
  const directoryText = nonEmpty(env.MCP_RELAY_ACME_DIRECTORY);
  if (directoryText !== undefined) {
    if (isHttpsUrl(directoryText)) acmeDirectoryUrl = directoryText;
    else problems.push('MCP_RELAY_ACME_DIRECTORY must be an https: URL');
  }

  let acmeEmail: string | null = null;
  const emailText = nonEmpty(env.MCP_RELAY_ACME_EMAIL);
  if (emailText !== undefined) {
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailText)) acmeEmail = emailText;
    else problems.push('MCP_RELAY_ACME_EMAIL must be an email address');
  }

  const ticketKey = decodeRelayTicketKey(env.MCP_RELAY_TICKET_KEY);
  if (ticketKey === null) problems.push('MCP_RELAY_TICKET_KEY must be 32 random bytes in standard base64');

  const gateway = loadGatewayConfig(env, problems);

  if (problems.length > 0 || ticketKey === null) return { ok: false, problems };
  return {
    ok: true,
    config: { listenHost, listenPort, proxyProtocol, dataDir, acmeDirectoryUrl, acmeEmail, ticketKey, gateway },
  };
}

const DNS_NAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CHALLENGE_RE = /^[\x21-\x7e]{1,512}$/;
const REVIEW_USERNAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Null when MCP_GATEWAY_HOSTNAME is unset or when a gateway variable is invalid (each adds its problem). */
function loadGatewayConfig(env: Readonly<Record<string, string | undefined>>, problems: string[]): GatewayConfig | null {
  const hostname = nonEmpty(env.MCP_GATEWAY_HOSTNAME);
  if (hostname === undefined) return null;
  const before = problems.length;

  if (!DNS_NAME_RE.test(hostname) || hostname === RELAY_CONTROL_HOST || RELAY_HOSTNAME_RE.test(hostname)) {
    problems.push('MCP_GATEWAY_HOSTNAME must be a lowercase DNS name other than the control host and the per-machine names');
  }

  const key = decodeRelayTicketKey(env.MCP_GATEWAY_KEY);
  if (key === null) problems.push('MCP_GATEWAY_KEY must be 32 random bytes in standard base64');

  const secret = nonEmpty(env.MCP_GATEWAY_SECRET);
  if (secret === undefined || decodeRelayTicketKey(secret) === null) {
    problems.push('MCP_GATEWAY_SECRET must be 32 random bytes in standard base64');
  }

  let accountUrl = DEFAULT_GATEWAY_ACCOUNT_URL;
  const accountText = nonEmpty(env.MCP_GATEWAY_ACCOUNT_URL);
  if (accountText !== undefined) {
    const origin = httpsOriginOf(accountText);
    if (origin !== null) accountUrl = origin;
    else problems.push('MCP_GATEWAY_ACCOUNT_URL must be an https origin such as https://account.overdeck.ai');
  }

  let openaiChallenge: string | null = null;
  const challengeText = nonEmpty(env.MCP_GATEWAY_OPENAI_CHALLENGE);
  if (challengeText !== undefined) {
    if (CHALLENGE_RE.test(challengeText)) openaiChallenge = challengeText;
    else problems.push('MCP_GATEWAY_OPENAI_CHALLENGE must be 1 to 512 visible ASCII characters');
  }

  let reviewLogin: ReviewLoginConfig | null = null;
  const reviewText = nonEmpty(env.MCP_GATEWAY_REVIEW_LOGIN);
  if (reviewText !== undefined) {
    reviewLogin = parseReviewLogin(reviewText);
    if (reviewLogin === null) {
      problems.push('MCP_GATEWAY_REVIEW_LOGIN must be JSON with username, passwordSha256 (64 lowercase hex), userId and email');
    }
  }

  if (problems.length > before || key === null || secret === undefined) return null;
  return { hostname, key, secret, accountUrl, openaiChallenge, reviewLogin };
}

function httpsOriginOf(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  // `new URL` drops an empty '?' or '#'; refuse them too so the value is exactly an origin.
  if (value.includes('?') || value.includes('#')) return null;
  return url.origin;
}

function parseReviewLogin(text: string): ReviewLoginConfig | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { username, passwordSha256, userId, email } = parsed as Record<string, unknown>;
  if (typeof username !== 'string' || !REVIEW_USERNAME_RE.test(username)) return null;
  if (typeof passwordSha256 !== 'string' || !SHA256_HEX_RE.test(passwordSha256)) return null;
  if (typeof userId !== 'string' || userId.length < 1 || userId.length > 128 || hasControlChar(userId)) return null;
  if (typeof email !== 'string' || email.length > 254 || !EMAIL_RE.test(email)) return null;
  return { username, passwordSha256, userId, email };
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
