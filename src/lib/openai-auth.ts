/**
 * openai-auth.ts
 *
 * Reads Codex/ChatGPT local auth state and keeps the CLIProxy subscription
 * credential store in sync. Claude Code runs OpenAI models only on the
 * ChatGPT subscription, routed via CLIProxyAPI, because api.openai.com does not
 * expose an Anthropic-compatible /v1/messages endpoint. An OpenAI API key works
 * with Codex, Pi, Oh My Pi and Prime Agent; openai-route.ts decides which one a
 * launch uses.
 */

import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { bridgeCodexAuthToCliproxy } from './cliproxy.js';

export interface OpenAIAuthStatus {
  /** True if Codex auth storage exists locally. */
  installed: boolean;
  /** True if Codex/ChatGPT OAuth refresh credentials are available. */
  loggedIn: boolean;
  /** True if the access token is expired, even if refresh may still succeed. */
  expired: boolean;
  /** Auth mode persisted by Codex (usually "chatgpt" for subscription auth). */
  authMode: string | null;
  /** Codex account identifier, if present. */
  accountId: string | null;
  /** When Codex last refreshed auth state, if recorded. */
  lastRefresh: string | null;
  /** Access-token expiry timestamp in ms, if it can be derived from the JWT. */
  accessTokenExpiresAt: number | null;
  /** True when an OpenAI API key is present in auth.json or env. */
  hasOpenAIApiKey: boolean;
  /** True when Overdeck bridged ~/.codex/auth.json into CLIProxy config. */
  bridgedFromCodex: boolean;
}

interface RawAuthFile {
  auth_mode?: unknown;
  last_refresh?: unknown;
  OPENAI_API_KEY?: unknown;
  tokens?: {
    id_token?: unknown;
    access_token?: unknown;
    refresh_token?: unknown;
    account_id?: unknown;
  };
}

/** Path of the Codex CLI auth file (`~/.codex/auth.json`). */
export function getCodexAuthPath(): string {
  return join(homedir(), '.codex', 'auth.json');
}

function decodeBase64Url(value: string): string | null {
  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    return Buffer.from(normalized + padding, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

function decodeJwtPayload(token: string | null): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;

  const decoded = decodeBase64Url(parts[1]);
  if (!decoded) return null;

  try {
    return JSON.parse(decoded) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function getJwtExpiry(token: string | null): number | null {
  const payload = decodeJwtPayload(token);
  return typeof payload?.exp === 'number' ? payload.exp * 1000 : null;
}

async function readCodexAuthAsync(authPath: string): Promise<RawAuthFile | null> {
  if (!existsSync(authPath)) return null;
  try {
    return JSON.parse(await readFile(authPath, 'utf8')) as RawAuthFile;
  } catch {
    return null;
  }
}

function hasApiKey(raw: RawAuthFile | null): boolean {
  return !!process.env.OPENAI_API_KEY
    || (typeof raw?.OPENAI_API_KEY === 'string' && raw.OPENAI_API_KEY.trim().length > 0);
}

function buildStatus(raw: RawAuthFile | null, installed: boolean, bridgedFromCodex: boolean): OpenAIAuthStatus {
  const authMode = typeof raw?.auth_mode === 'string' ? raw.auth_mode : null;
  const lastRefresh = typeof raw?.last_refresh === 'string' ? raw.last_refresh : null;
  const codexAccessToken = typeof raw?.tokens?.access_token === 'string' ? raw.tokens.access_token : null;
  const codexRefreshToken = typeof raw?.tokens?.refresh_token === 'string' ? raw.tokens.refresh_token : null;
  const codexIdToken = typeof raw?.tokens?.id_token === 'string' ? raw.tokens.id_token : null;
  const codexAccountId = typeof raw?.tokens?.account_id === 'string' ? raw.tokens.account_id : null;
  const accessTokenExpiresAt = getJwtExpiry(codexAccessToken) ?? getJwtExpiry(codexIdToken);

  return {
    installed,
    loggedIn: !!codexRefreshToken,
    expired: !!(accessTokenExpiresAt && accessTokenExpiresAt < Date.now()),
    authMode,
    accountId: codexAccountId,
    lastRefresh,
    accessTokenExpiresAt,
    hasOpenAIApiKey: hasApiKey(raw),
    bridgedFromCodex,
  };
}

/** Read the OpenAI (Codex) auth file and report whether usable credentials exist. */
export async function getOpenAIAuthStatus(): Promise<OpenAIAuthStatus> {
  const codexDir = join(homedir(), '.codex');
  const authPath = getCodexAuthPath();
  const installed = existsSync(codexDir) || existsSync(authPath);
  const raw = await readCodexAuthAsync(authPath);

  let bridgedFromCodex = false;
  try {
    if (await bridgeCodexAuthToCliproxy()) {
      bridgedFromCodex = true;
    }
  } catch { /* non-fatal — cliproxy bridge is best-effort */ }

  return buildStatus(raw, installed, bridgedFromCodex);
}

/** The API key in the user's Codex auth file, for `openAiRoute`; null when there is none. */
export async function readCodexAuthApiKey(): Promise<string | null> {
  const key = (await readCodexAuthAsync(getCodexAuthPath()))?.OPENAI_API_KEY;
  return typeof key === 'string' && key.trim() ? key.trim() : null;
}
