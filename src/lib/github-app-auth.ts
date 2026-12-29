/**
 * GitHub App authentication primitives (PAN-536, PAN-5153).
 *
 * This module owns the App's credentials (`APP_DIR`), the App
 * JWT, and the per-installation tokens (in memory and in `github-app-token-store.ts`). One App can have many
 * installations: the home installation (`installation-id`) plus any other
 * installation that covers a repository. The token functions take an optional
 * installation id and default to the home installation.
 *
 * It imports nothing from github-app.ts, github-app-installations.ts or
 * github-repo-identity.ts, so those modules can depend on it without a cycle.
 */

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { createSign } from 'crypto';
import { rememberCallers } from './call-site.js';
import { AppTokenStore } from './github-app-token-store.js';
import { gitHubNetworkCall, isWriteMethod, type GitHubNetworkCallOptions } from './github-quota/github-door.js';
import { appAuthFetch } from './github-quota/rest-meter.js';
import { currentNetworkLane, defaultNetworkLane } from './network/network-call.js';
import { withRequestLimit } from './time-limit.js';
import { userAccess } from './user-access.js';

/** The App of this home (PAN-7850): ~/.overdeck/github-app in the user's one. */
export const APP_DIR = userAccess().githubAppDir;

/**
 * Upper bound on one GitHub App API request, including reading its body
 * (PAN-4047). Without it a hung connection blocks the caller forever.
 */
export const GITHUB_API_TIMEOUT_MS = 30_000;

/**
 * A GitHub App API request did not finish within its timeout. It is an Error,
 * so every caller that already catches a failed forge call handles it.
 */
export class GitHubRequestTimeoutError extends Error {
  readonly _tag = 'GitHubRequestTimeoutError';

  constructor(
    readonly operation: string,
    readonly timeoutMs: number,
  ) {
    super(`GitHub API ${operation} timed out after ${timeoutMs}ms`);
    this.name = 'GitHubRequestTimeoutError';
  }
}

/**
 * Run one GitHub request in its turn in `networkCall`, and end it after
 * `timeoutMs`. `run` receives the signal to pass to fetch and should read the
 * response body inside the callback so a stalled body is bounded too. The
 * race (`withRequestLimit`) makes the bound hold even if the request ignores the signal.
 * The limit starts when the request is sent, so its end tells the breaker that
 * GitHub did not answer. `operation` starts with the HTTP method, which says
 * whether the request is a write; `write` overrides it. A stack ends at the limit,
 * so who asked is remembered for the ledger line (PAN-7476). With a `limit` the
 * call first waits for the end of a burst pause, outside of `timeoutMs` (PAN-7625).
 */
export async function withGitHubTimeout<T>(
  operation: string,
  run: (signal: AbortSignal) => Promise<T>,
  options: { timeoutMs?: number; write?: boolean } & Pick<GitHubNetworkCallOptions, 'caller' | 'ledger' | 'limit' | 'inPause'> = {},
): Promise<T> {
  const { timeoutMs = GITHUB_API_TIMEOUT_MS, write = isWriteMethod(operation.split(' ')[0]), caller, ledger, limit, inPause } = options;
  return rememberCallers(() => gitHubNetworkCall(
    { caller, ledger, write, waitLimitMs: timeoutMs, limit, inPause },
    () => withRequestLimit(operation, timeoutMs, run, () => new GitHubRequestTimeoutError(operation, timeoutMs)),
  ));
}

export interface GitHubAppConfig {
  appId: string;
  installationId: string;
  privateKey: string;
}

export interface InstallationToken {
  token: string;
  expiresAt: string; // ISO timestamp
  permissions?: Record<string, string>;
}

/**
 * Check if the GitHub App is configured (credentials exist)
 */
export function isGitHubAppConfigured(): boolean {
  return (
    existsSync(join(APP_DIR, 'app-id')) &&
    existsSync(join(APP_DIR, 'private-key.pem')) &&
    existsSync(join(APP_DIR, 'installation-id'))
  );
}

/**
 * Load GitHub App credentials from `APP_DIR`
 */
export function loadGitHubAppConfig(): GitHubAppConfig | null {
  if (!isGitHubAppConfigured()) return null;
  try {
    return {
      appId: readFileSync(join(APP_DIR, 'app-id'), 'utf-8').trim(),
      installationId: readFileSync(join(APP_DIR, 'installation-id'), 'utf-8').trim(),
      privateKey: readFileSync(join(APP_DIR, 'private-key.pem'), 'utf-8'),
    };
  } catch {
    return null;
  }
}

/**
 * Generate a JWT for GitHub App authentication
 */
export function generateAppJwt(appId: string, privateKey: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iat: now - 60, // 60s clock drift allowance
    // GitHub rejects exp more than 600s ahead of *its* clock. A local clock
    // running even a few seconds fast made `now + 600` land at 608s and 401 with
    // "'Expiration time' claim ('exp') is too far in the future", so leave 60s
    // of headroom instead of sitting exactly on the limit.
    exp: now + 540,
    iss: appId,
  })).toString('base64url');

  const signer = createSign('SHA256');
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(privateKey, 'base64url');

  return `${header}.${payload}.${signature}`;
}

/**
 * Mint an installation access token. `installationId` defaults to the home
 * installation from `config` (or the loaded config).
 */
export async function generateInstallationTokenBody(
  config?: GitHubAppConfig,
  installationId?: string,
): Promise<InstallationToken> {
  const appConfig = config || loadGitHubAppConfig();
  if (!appConfig) {
    throw new Error('GitHub App not configured. Run: pan github connect');
  }

  const jwt = generateAppJwt(appConfig.appId, appConfig.privateKey);
  const id = installationId ?? appConfig.installationId;

  const data = await withGitHubTimeout('POST installation access token', async (signal) => {
    const response = await appAuthFetch(
      `/app/installations/${id}/access_tokens`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${jwt}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'overdeck',
        },
        signal,
      }
    );

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Failed to generate installation token: ${response.status} ${text}`);
    }

    return await response.json() as {
      token: string;
      expires_at: string;
      permissions?: Record<string, string>;
    };
    // A token is minted for whatever comes next, so it goes in that call's lane.
  }, { write: false });
  return {
    token: data.token,
    expiresAt: data.expires_at,
    permissions: data.permissions,
  };
}

/** PAN-4264: a minted installation token is reused until 5 minutes before it expires. */
export const INSTALLATION_TOKEN_REUSE_MARGIN_MS = 5 * 60_000;
/** PAN-5153: one memoized token per installation id. */
const installationTokenMemo = new Map<string, { token: string; expiresAtMs: number }>();
/** Tokens being minted, by installation and whether somebody waits for them. */
const minting = new Map<string, Promise<string>>();
let tokenStore = new AppTokenStore(APP_DIR);

/** Drop every memoized installation token, and take another store (tests only). */
export function resetInstallationTokenCacheForTests(store: AppTokenStore = new AppTokenStore(APP_DIR)): void {
  installationTokenMemo.clear();
  minting.clear();
  tokenStore = store;
}

/**
 * PAN-7439: call it with each refused answer to an installation token. A 401 ends that token, and so does a missing
 * permission: it may have been granted since the token was minted.
 */
export function forgetRefusedInstallationToken(token: string, status: number, errorText: string | undefined): void {
  if (status !== 401 && !(status === 403 && errorText?.includes('Resource not accessible by integration'))) return;
  for (const [id, entry] of installationTokenMemo) if (entry.token === token) installationTokenMemo.delete(id);
  tokenStore.forget(token);
}

async function mintInstallationToken(config: GitHubAppConfig, id: string): Promise<string> {
  return (await mintAndKeep(config, id)).token;
}

async function mintAndKeep(config: GitHubAppConfig, id: string): Promise<InstallationToken> {
  const minted = await generateInstallationTokenBody(config, id);
  const { token, expiresAt } = minted;
  const expiresAtMs = Date.parse(expiresAt);
  if (Number.isFinite(expiresAtMs)) {
    installationTokenMemo.set(id, { token, expiresAtMs });
    tokenStore.set(config.appId, id, { token, expiresAt });
  } else {
    installationTokenMemo.delete(id);
  }
  return minted;
}

/**
 * PAN-7580: what the installation may do now. GitHub says so only with a new token. That token is used from here on: one
 * from before a permission was granted does not have it.
 */
export async function refreshInstallationPermissions(id: string): Promise<Record<string, string>> {
  const config = loadGitHubAppConfig();
  if (!config) throw new Error('GitHub App not configured. Run: pan github connect');
  return (await mintAndKeep(config, id)).permissions ?? {};
}

/**
 * A usable token for `installationId` (default: the home installation),
 * reused from the memo or the file until 5 minutes before it expires. Callers at
 * the same time share one mint.
 */
export async function getInstallationAccessToken(installationId?: string): Promise<string> {
  const config = loadGitHubAppConfig();
  if (!config) {
    throw new Error('GitHub App not configured. Run: pan github connect');
  }
  const id = installationId ?? config.installationId;
  const isGood = (expiresAtMs: number) => Date.now() < expiresAtMs - INSTALLATION_TOKEN_REUSE_MARGIN_MS;
  const memo = installationTokenMemo.get(id);
  if (memo && isGood(memo.expiresAtMs)) return memo.token;
  const stored = tokenStore.get(config.appId, id);
  if (stored && isGood(Date.parse(stored.expiresAt))) {
    installationTokenMemo.set(id, { token: stored.token, expiresAtMs: Date.parse(stored.expiresAt) });
    return stored.token;
  }
  // A background mint may be refused unsent, so what somebody waits for does not join one.
  const isForeground = (currentNetworkLane() ?? defaultNetworkLane()) === 'foreground';
  const running = minting.get(`${id} foreground`) ?? (isForeground ? undefined : minting.get(id));
  if (running) return running;
  const key = isForeground ? `${id} foreground` : id;
  const mint = mintInstallationToken(config, id).finally(() => { if (minting.get(key) === mint) minting.delete(key); });
  minting.set(key, mint);
  return mint;
}
