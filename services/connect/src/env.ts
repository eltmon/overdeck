/**
 * Env, Deps and configuration for the connect service (PRD PAN-2356 WI-3).
 *
 * PUBLIC_BASE_URL is the only required value: without it every route except /healthz returns 503.
 * Missing TURN secrets are not a 503: the directory and direct connections still work, the relay
 * answers `turn_unavailable`, and /healthz reports `turn: false`. Missing push secrets are not a
 * 503 either: that platform's pushes answer `delivery_failed` (push/config.ts, PAN-4830).
 * Missing Linear secrets (PAN-6140) are not a 503: the Linear routes answer `integration_not_configured`
 * and /healthz reports `linear: false`. Missing Slack secrets (PAN-6141) are not a 503 either: the Slack
 * routes answer `slack_not_configured` and /healthz reports `slack: false`. Missing Jira secrets (PAN-6924)
 * are not a 503 either: Jira frames answer `integration_not_configured` and /healthz reports `jira: false`.
 * Missing Google Chat values (PAN-7672) are not a 503 either: its frames answer `integration_not_configured`,
 * its routes `google_chat_not_configured`, and /healthz reports `googleChat: false`.
 * Without ACCOUNT_BASE_URL (PAN-6957) no new integration sign-in can start, because its owner check runs on
 * account.overdeck.ai: `integration-install-start` answers `integration_not_configured`, the Linear and Slack
 * `/install` pages answer 503 and Jira reports paused (`jira: false`). Tokens, lists, allowlists and uninstalls
 * of existing installs keep working.
 * Without FILES_BASE_URL (PAN-8329) no file can be sent to a Google Chat space and no link to one opens.
 */
import type { ConnectPlan } from '../../../packages/contracts/src/connect.ts';
import type { AccountBinding } from './account-types.ts';
import type { ServiceAccount } from './push/service-account.ts';
import { parseServiceAccount } from './push/service-account.ts';

export interface Env {
  DIRECTORY: DurableObjectNamespace;
  /** PAN-6140: one IntegrationInstall Durable Object per provider workspace. */
  INSTALLS: DurableObjectNamespace;
  ACCOUNT: AccountBinding;
  /** Absent ⇒ no limit (Miniflare and unit tests); the production wrangler config always binds both. */
  INBOX_LIMIT?: RateLimit;
  CONNECT_LIMIT?: RateLimit;
  /** PAN-8155: directory messages per device (1,500 per 60 s, frame-limit.ts); absent ⇒ no limit. */
  FRAME_LIMIT?: RateLimit;
  /** PAN-6140: limits Linear webhooks per organizationId (120 per 60 s); absent ⇒ no limit. */
  INTEGRATION_LIMIT?: RateLimit;
  PUBLIC_BASE_URL?: string;
  /** Comma-separated STUN URLs handed to machines for direct connections. */
  STUN_URLS?: string;
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  /** Positive integer overriding the 50 GB monthly relay cap, for staging tests only. */
  RELAY_CAP_BYTES?: string;
  /** PAN-5701: device re-check interval in ms (a test seam; default 10 minutes). */
  DEVICE_RECHECK_MS?: string;
  /** Worker secrets for iOS push (PAN-4830): the `.p8` auth key PEM, its key id and the team id. */
  APNS_KEY_P8?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  /** Worker secrets for Android push (PAN-4830): the service-account JSON and the Firebase project id. */
  FCM_SERVICE_ACCOUNT_JSON?: string;
  FCM_PROJECT_ID?: string;
  /** Worker secrets for the Linear app (PAN-6140): OAuth client id and secret, and the webhook signing secret. */
  LINEAR_CLIENT_ID?: string;
  LINEAR_CLIENT_SECRET?: string;
  LINEAR_WEBHOOK_SECRET?: string;
  /** Worker secrets for the Slack app (PAN-6141): OAuth client id and secret, and the request signing secret. */
  SLACK_CLIENT_ID?: string;
  SLACK_CLIENT_SECRET?: string;
  SLACK_SIGNING_SECRET?: string;
  /** Worker secrets for the Jira Cloud app (PAN-6924): OAuth client id and secret. */
  JIRA_CLIENT_ID?: string;
  JIRA_CLIENT_SECRET?: string;
  /** PAN-6924 D-5: any non-empty value stops new Jira sign-ins; existing grants keep working. */
  JIRA_INSTALLS_PAUSED?: string;
  /** Worker secrets for the Google Chat app (PAN-7672): its Google Cloud project number, and the OAuth client id and secret of the sign-in. */
  GOOGLE_CHAT_PROJECT_NUMBER?: string;
  GOOGLE_CHAT_CLIENT_ID?: string;
  GOOGLE_CHAT_CLIENT_SECRET?: string;
  /** Worker secret (PAN-7717): the JSON key of the service account the Google Chat app posts with. */
  GOOGLE_CHAT_SERVICE_ACCOUNT_JSON?: string;
  /** Worker secret (PAN-6140): `<id>:<base64 32-byte key>` entries, comma-separated, newest first (token-crypto.ts). */
  INTEGRATION_TOKEN_KEYS?: string;
  /** Var (PAN-6957): the account service origin, https://account.overdeck.ai, where install links pass the owner check. */
  ACCOUNT_BASE_URL?: string;
  /** Var (PAN-8329): the host of the files sent to Google Chat spaces, https://files.overdeck.ai. Its links hold keys, so this Worker must never log request addresses. */
  FILES_BASE_URL?: string;
}

/** Time, outbound HTTP and randomness are injected so tests control all three without waiting. */
export interface Deps {
  now(): number;
  fetch: typeof fetch;
  randomBytes(n: number): Uint8Array;
}

export const productionDeps: Deps = {
  now: () => Date.now(),
  fetch: (input, init) => globalThis.fetch(input, init),
  randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
};

export interface TurnConfig {
  keyId: string;
  apiToken: string;
}

export interface Config {
  /** No trailing slash. */
  publicBaseUrl: string;
  stunUrls: string[];
  /** null when either TURN secret is unset: no relay. */
  turn: TurnConfig | null;
}

export type ConfigResult = { ok: true; config: Config } | { ok: false; missing: string[] };

export function present(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** TURN credentials, independent of PUBLIC_BASE_URL so /healthz can report them on their own. */
export function parseTurnConfig(env: Env): TurnConfig | null {
  if (!present(env.TURN_KEY_ID) || !present(env.TURN_KEY_API_TOKEN)) return null;
  return { keyId: env.TURN_KEY_ID.trim(), apiToken: env.TURN_KEY_API_TOKEN.trim() };
}

export interface LinearConfig {
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  /** Unparsed; integrations/token-crypto.ts parses the key set. */
  tokenKeysRaw: string;
}

/** PAN-6140: the Linear app secrets, or null unless all four are set. */
export function parseLinearConfig(env: Env): LinearConfig | null {
  if (!present(env.LINEAR_CLIENT_ID) || !present(env.LINEAR_CLIENT_SECRET) || !present(env.LINEAR_WEBHOOK_SECRET) || !present(env.INTEGRATION_TOKEN_KEYS)) {
    return null;
  }
  return {
    clientId: env.LINEAR_CLIENT_ID.trim(),
    clientSecret: env.LINEAR_CLIENT_SECRET.trim(),
    webhookSecret: env.LINEAR_WEBHOOK_SECRET.trim(),
    tokenKeysRaw: env.INTEGRATION_TOKEN_KEYS.trim(),
  };
}

export interface SlackConfig {
  clientId: string;
  clientSecret: string;
  signingSecret: string;
  /** Unparsed; integrations/token-crypto.ts parses the key set. */
  tokenKeysRaw: string;
}

/** PAN-6141: the Slack app secrets, or null unless all three and INTEGRATION_TOKEN_KEYS are set. */
export function parseSlackConfig(env: Env): SlackConfig | null {
  if (!present(env.SLACK_CLIENT_ID) || !present(env.SLACK_CLIENT_SECRET) || !present(env.SLACK_SIGNING_SECRET) || !present(env.INTEGRATION_TOKEN_KEYS)) {
    return null;
  }
  return {
    clientId: env.SLACK_CLIENT_ID.trim(),
    clientSecret: env.SLACK_CLIENT_SECRET.trim(),
    signingSecret: env.SLACK_SIGNING_SECRET.trim(),
    tokenKeysRaw: env.INTEGRATION_TOKEN_KEYS.trim(),
  };
}

export interface JiraConfig {
  clientId: string;
  clientSecret: string;
  /** Unparsed; integrations/token-crypto.ts parses the key set. */
  tokenKeysRaw: string;
}

/** PAN-6924: the Jira app secrets, or null unless both, INTEGRATION_TOKEN_KEYS and an https PUBLIC_BASE_URL are set. */
export function parseJiraConfig(env: Env): JiraConfig | null {
  if (!present(env.JIRA_CLIENT_ID) || !present(env.JIRA_CLIENT_SECRET) || !present(env.INTEGRATION_TOKEN_KEYS) || !isHttpsUrl(env.PUBLIC_BASE_URL)) {
    return null;
  }
  return {
    clientId: env.JIRA_CLIENT_ID.trim(),
    clientSecret: env.JIRA_CLIENT_SECRET.trim(),
    tokenKeysRaw: env.INTEGRATION_TOKEN_KEYS.trim(),
  };
}

export interface GoogleChatConfig {
  clientId: string;
  clientSecret: string;
  /** The service account that signs this app's events: the only `email` its bearer token may carry. */
  senderEmail: string;
  /** PAN-7717: the account the app posts with. Its token reaches every customer's spaces, so it never leaves the Worker. */
  serviceAccount: ServiceAccount;
}

/**
 * PAN-7672: the Google Chat app's values, or null unless all four and an https PUBLIC_BASE_URL are set, the project
 * number is digits and the service account parses (PAN-7717 D-9: an app that could never answer is off).
 */
export function parseGoogleChatConfig(env: Env): GoogleChatConfig | null {
  if (!present(env.GOOGLE_CHAT_PROJECT_NUMBER) || !present(env.GOOGLE_CHAT_CLIENT_ID) || !present(env.GOOGLE_CHAT_CLIENT_SECRET) || !isHttpsUrl(env.PUBLIC_BASE_URL)) {
    return null;
  }
  const projectNumber = env.GOOGLE_CHAT_PROJECT_NUMBER.trim();
  const serviceAccount = parseServiceAccount(env.GOOGLE_CHAT_SERVICE_ACCOUNT_JSON);
  if (!/^\d+$/.test(projectNumber) || serviceAccount === null) return null;
  return {
    clientId: env.GOOGLE_CHAT_CLIENT_ID.trim(),
    clientSecret: env.GOOGLE_CHAT_CLIENT_SECRET.trim(),
    senderEmail: `service-${projectNumber}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`,
    serviceAccount,
  };
}

/** PAN-6957 D-12: the owner check's account origin: an https origin with no path, query, fragment or credentials; else null. */
export function parseOwnerCheckConfig(env: Env): { accountBaseUrl: string } | null {
  const accountBaseUrl = httpsOrigin(env.ACCOUNT_BASE_URL);
  return accountBaseUrl === null ? null : { accountBaseUrl };
}

/** PAN-8329 D-4: the origin that serves shared files and nothing else, under the same rule; null ⇒ no file can be shared. */
export function filesBaseUrl(env: Env): string | null {
  return httpsOrigin(env.FILES_BASE_URL);
}

function httpsOrigin(value: string | undefined): string | null {
  if (!present(value)) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') return null;
  return url.origin;
}

/**
 * PAN-6924 D-5: whether a new Jira sign-in may start. A pause leaves tokens, status and uninstall working.
 * PAN-6957: a sign-in also needs the owner check, so no ACCOUNT_BASE_URL reads as paused.
 */
export function jiraInstallsOpen(env: Env): boolean {
  return parseJiraConfig(env) !== null && !present(env.JIRA_INSTALLS_PAUSED) && parseOwnerCheckConfig(env) !== null;
}

function isHttpsUrl(value: string | undefined): boolean {
  if (!present(value)) return false;
  try {
    return new URL(value.trim()).protocol === 'https:';
  } catch {
    return false;
  }
}

export function parseConfig(env: Env): ConfigResult {
  if (!present(env.PUBLIC_BASE_URL)) return { ok: false, missing: ['PUBLIC_BASE_URL'] };
  return {
    ok: true,
    config: {
      publicBaseUrl: env.PUBLIC_BASE_URL.trim().replace(/\/+$/, ''),
      stunUrls: (env.STUN_URLS ?? '').split(',').map((u) => u.trim()).filter((u) => u !== ''),
      turn: parseTurnConfig(env),
    },
  };
}

/**
 * Internal Worker→Durable Object paths. A Durable Object stub is reachable only from this Worker,
 * so the Durable Object trusts the headers below and never reads the public `Authorization` header.
 *
 * - `GET /socket` (upgrade) with `HDR_IDENTITY`: a machine's directory socket.
 * - `POST /inbox` with `HDR_INBOX_SECRET_HASH` and `HDR_INBOX_HEADERS`, body = the raw event (≤ 256 KiB):
 *   a webhook event for one of the account's inboxes. The answer is the public answer.
 * - `POST /integration-*` (PAN-6140): the account DO paths the install DO and the OAuth routes call;
 *   request and answer bodies are in PRD PAN-6140 section 8.
 */
export const INTERNAL = {
  socket: '/socket',
  inbox: '/inbox',
  /** PAN-6140: account DO paths the install DO and the OAuth routes call. */
  integrationState: '/integration-state',
  integrationInstalled: '/integration-installed',
  integrationRemoved: '/integration-removed',
  integrationNotify: '/integration-notify',
  integrationEvent: '/integration-event',
} as const;

/** PAN-6140: install DO paths (integrations/install.ts). Reachable only through a DO stub. */
export const INSTALL_PATHS = {
  install: '/install', event: '/event', revoked: '/revoked', token: '/token', status: '/status',
  allowlist: '/allowlist', uninstall: '/uninstall', expired: '/expired',
  /** PAN-7717: one Google Chat call; the body is `{ environmentId, call }` and the answer an IntegrationChatResult. */
  chat: '/chat',
} as const;

/** The calling account DO's id (hex), sent on every account DO → install DO request. */
export const HDR_ACCOUNT_DO = 'X-Connect-Account-Do';
/**
 * PAN-6141: which provider's host an IntegrationInstall request is for (`slack`, `jira`); absent means
 * Linear, so every request from before Slack keeps reaching the Linear host.
 */
export const HDR_PROVIDER = 'X-Connect-Provider';

/** SHA-256 hex of the inbox secret from the URL; the secret itself never reaches the Durable Object. */
export const HDR_INBOX_SECRET_HASH = 'X-Connect-Inbox-Secret-Hash';
/** JSON object of the kept webhook headers (inbox.ts KEPT_HEADERS), lower-cased. */
export const HDR_INBOX_HEADERS = 'X-Connect-Inbox-Headers';
/** PAN-5701: the inbox caller's IP (`CF-Connecting-IP`), for the wrong-secret limit. */
export const HDR_INBOX_CLIENT_IP = 'X-Connect-Inbox-Client-Ip';

/** JSON `ConnectIdentity` of the verified device (D-2356-2). */
export const HDR_IDENTITY = 'X-Connect-Identity';

/** Who a verified device token belongs to, and what its plan allows. */
export interface ConnectIdentity {
  userId: string;
  githubId: number;
  deviceId: string;
  /**
   * PAN-5700: the environment (machine environment id or phone/connector client id) the device was
   * minted for; '' when the account Worker reports none; null when the account Worker predates the field.
   */
  environmentId: string | null;
  plan: ConnectPlan;
  /** null ⇒ no machine limit. */
  maxDevices: number | null;
  /**
   * PAN-6231: the sha256-hex hash of the device token this socket authenticated with. Stored so the
   * periodic re-check can drop a socket whose token was rotated away (same device id, new token).
   * Absent on an internal/identity-header connection that carries no token.
   */
  tokenHash?: string;
}
