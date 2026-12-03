/**
 * Sprites token source (PAN-5838 WI-3, D-6).
 *
 * Every Sprites API call sends `Authorization: Bearer <Sprites token>`; a Fly.io
 * token does not work there. The token comes from, in order:
 *
 * 1. the environment variable named by `remote.sprites.api_token_env`
 *    (default `SPRITE_TOKEN`, the name `fly sprites` reads). A rejection of it
 *    is final: `refresh()` answers null and nothing is minted.
 * 2. the stored token file `${OVERDECK_HOME}/sprite-token.json` (mode 0600),
 *    when it was saved for the same organization.
 * 3. a mint from the operator's Fly login:
 *    `POST <api_url>/v1/organizations/<org>/tokens`, header `Authorization: FlyV1 <fly token>`,
 *    body `{"description":"overdeck"}` (flyctl `internal/spritestate/tokens.go`, `MintToken`).
 *    The Fly token is `FLY_API_TOKEN` when set, else flyctl's stored login; on a
 *    401/403 from the mint endpoint the flyctl source refreshes once (its stored
 *    discharge tokens expire within minutes) and the mint is retried. The minted
 *    token is saved to the token file.
 *
 * A stored or minted token that the Sprites API rejects is replaced by one more
 * mint. Refresh state is process-wide, like `fly-token.ts`: concurrent
 * rejections share one in-flight mint, and a failed mint suppresses further
 * mints for {@link MINT_COOLDOWN_MS}, as does a rejection of a token minted less than
 * that long ago. No token value ever appears in an error
 * message or a log line (NFR-2); the WI-1 spike showed the mint endpoint
 * answers 403 `billing_past_due` while a Fly bill is unpaid, so the API's own
 * error code and message are passed on instead.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { RemoteConfig } from '../config.js';
import { getOverdeckHome } from '../paths.js';
import { flyctlTokenSource, readStoredFlyTokenSync, staticFlyTokenSource, type FlyTokenSource } from './fly-token.js';

export const SPRITE_TOKEN_FILENAME = 'sprite-token.json';
export const DEFAULT_SPRITES_API_URL = 'https://api.sprites.dev';
export const DEFAULT_SPRITES_ORG = 'personal';
export const DEFAULT_SPRITE_TOKEN_ENV = 'SPRITE_TOKEN';
export const MINT_COOLDOWN_MS = 60_000;

export const SPRITE_TOKEN_FIX =
  'Set SPRITE_TOKEN, run `pan machines sprite-token --stdin` with a token from https://fly.io/dashboard/<org>/sprites/tokens, or log in with `fly auth login`.';

/** Where a Sprites API client gets the bearer token it sends. */
export interface SpriteTokenSource {
  /** `env`: the configured variable; `stored`: the token file; `minted`: minted from the Fly login just now. */
  readonly origin: 'env' | 'stored' | 'minted';
  /** The token to send now. */
  current(): Promise<string>;
  /**
   * Called after a 401/403 for `rejected`. Returns a different token to retry
   * once with, or null when there is none (always null for an env token).
   */
  refresh?(rejected: string): Promise<string | null>;
}

export class SpriteTokenError extends Error {
  constructor(
    readonly code: 'no-sprite-token' | 'sprite-token-rejected',
    message: string,
  ) {
    super(message);
    this.name = 'SpriteTokenError';
  }
}

export interface SpriteTokenDeps {
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  /** The Fly token to mint with: `FLY_API_TOKEN`, else flyctl's stored login, else null. */
  flyTokenSource: () => FlyTokenSource | null;
  readStored: (org: string) => Promise<string | undefined>;
  save: (token: string, org: string) => Promise<void>;
  now: () => number;
}

interface SpriteTokenFile {
  v: 1;
  token: string;
  org: string;
  savedAt: string;
}

// Process-wide refresh state: one in-flight mint and one cooldown for every source.
let minted: { org: string; token: string; at: number } | null = null;
let inflight: Promise<string | null> | null = null;
let failedAt: number | null = null;

export function spriteTokenPath(): string {
  return join(getOverdeckHome(), SPRITE_TOKEN_FILENAME);
}

/** Save `token` for `org` to the token file: mode 0600, temp file then rename. */
export async function saveSpriteToken(token: string, org: string): Promise<void> {
  if (!token.trim()) throw new Error('saveSpriteToken: the token is empty');
  const home = getOverdeckHome();
  await mkdir(home, { recursive: true, mode: 0o700 });
  const temp = join(home, `${SPRITE_TOKEN_FILENAME}.${process.pid}.${randomUUID()}.tmp`);
  const body: SpriteTokenFile = { v: 1, token: token.trim(), org, savedAt: new Date().toISOString() };
  try {
    await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, spriteTokenPath());
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

function parseTokenFile(raw: string, org: string): string | undefined {
  try {
    const file = JSON.parse(raw) as Partial<SpriteTokenFile> | null;
    if (file?.v !== 1 || typeof file.token !== 'string' || file.token === '' || file.org !== org) return undefined;
    return file.token;
  } catch {
    return undefined;
  }
}

async function defaultReadStored(org: string): Promise<string | undefined> {
  try {
    return parseTokenFile(await readFile(spriteTokenPath(), 'utf8'), org);
  } catch {
    return undefined;
  }
}

function defaultFlyTokenSource(env: NodeJS.ProcessEnv): FlyTokenSource | null {
  const explicit = env.FLY_API_TOKEN?.trim();
  if (explicit) return staticFlyTokenSource(explicit);
  const stored = readStoredFlyTokenSync();
  return stored ? flyctlTokenSource(stored) : null;
}

function settings(remote: RemoteConfig | undefined): { org: string; envName: string; apiUrl: string } {
  const sprites = remote?.sprites;
  return {
    org: sprites?.org ?? DEFAULT_SPRITES_ORG,
    envName: sprites?.api_token_env ?? DEFAULT_SPRITE_TOKEN_ENV,
    apiUrl: (sprites?.api_url ?? DEFAULT_SPRITES_API_URL).replace(/\/+$/, ''),
  };
}

function resolveDeps(deps: Partial<SpriteTokenDeps>): SpriteTokenDeps {
  const env = deps.env ?? process.env;
  return {
    env,
    fetch: deps.fetch ?? fetch,
    flyTokenSource: deps.flyTokenSource ?? (() => defaultFlyTokenSource(env)),
    readStored: deps.readStored ?? defaultReadStored,
    save: deps.save ?? saveSpriteToken,
    now: deps.now ?? Date.now,
  };
}

/** The API's own `code` and `message`, never the request or a token. */
async function describeMintFailure(response: Response, secrets: string[]): Promise<string> {
  let detail = '';
  try {
    const body = (await response.json()) as { code?: unknown; message?: unknown; error?: unknown };
    const code = typeof body.code === 'string' ? body.code : '';
    const message = typeof body.message === 'string' ? body.message : typeof body.error === 'string' ? body.error : '';
    detail = [code, message].filter(Boolean).join(': ').slice(0, 200);
  } catch {
    detail = '';
  }
  for (const secret of secrets) if (secret) detail = detail.split(secret).join('<redacted>');
  return `HTTP ${response.status}${detail ? ` (${detail})` : ''}`;
}

/** Mint one Sprites token from the Fly login. Throws a token-free message on failure. */
async function mintSpriteToken(org: string, apiUrl: string, deps: SpriteTokenDeps): Promise<string> {
  const fly = deps.flyTokenSource();
  if (!fly) throw new Error('no Fly login to mint a Sprites token from');
  const url = `${apiUrl}/v1/organizations/${encodeURIComponent(org)}/tokens`;
  const post = (flyToken: string): Promise<Response> =>
    deps.fetch(url, {
      method: 'POST',
      headers: {
        authorization: `FlyV1 ${flyToken.trim().replace(/^FlyV1\s+/, '')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ description: 'overdeck' }),
    });

  let flyToken = await fly.current();
  let response = await post(flyToken);
  if ((response.status === 401 || response.status === 403) && fly.refresh) {
    const refreshed = await fly.refresh(flyToken);
    if (refreshed !== null) {
      flyToken = refreshed;
      response = await post(flyToken);
    }
  }
  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`the Sprites token mint failed: ${await describeMintFailure(response, [flyToken])}`);
  }
  let token: unknown;
  try {
    token = ((await response.json()) as { token?: unknown }).token;
  } catch {
    token = undefined;
  }
  if (typeof token !== 'string' || token === '') throw new Error('the Sprites token mint answered without a token');
  return token;
}

/** Mint, save and remember a token; shared by every source in this process. */
async function performMint(org: string, apiUrl: string, deps: SpriteTokenDeps): Promise<string> {
  const token = await mintSpriteToken(org, apiUrl, deps);
  minted = { org, token, at: deps.now() };
  failedAt = null;
  await deps.save(token, org);
  return token;
}

function refreshingSource(
  origin: 'stored' | 'minted',
  initial: string,
  org: string,
  apiUrl: string,
  deps: SpriteTokenDeps,
): SpriteTokenSource {
  return {
    origin,
    async current() {
      return minted !== null && minted.org === org ? minted.token : initial;
    },
    async refresh(rejected: string): Promise<string | null> {
      if (minted !== null && minted.org === org && minted.token !== rejected) return minted.token;
      if (failedAt !== null && deps.now() - failedAt < MINT_COOLDOWN_MS) return null;
      // A token minted moments ago and rejected again will not be fixed by another mint
      // (an org permission problem, say): wait out the cooldown instead of minting per call.
      if (minted !== null && minted.org === org && minted.token === rejected && deps.now() - minted.at < MINT_COOLDOWN_MS) return null;
      if (inflight) return inflight;
      inflight = performMint(org, apiUrl, deps)
        .catch(() => {
          failedAt = deps.now();
          return null;
        })
        .finally(() => {
          inflight = null;
        });
      return inflight;
    },
  };
}

/**
 * The token source for `remote` (D-6). Throws `SpriteTokenError('no-sprite-token')`
 * when there is no env token, no stored token for the org, and no Fly login to
 * mint from, or when that mint fails.
 */
export async function resolveSpriteTokenSource(
  remote: RemoteConfig | undefined,
  overrides: Partial<SpriteTokenDeps> = {},
): Promise<SpriteTokenSource> {
  const deps = resolveDeps(overrides);
  const { org, envName, apiUrl } = settings(remote);

  const envToken = deps.env[envName]?.trim();
  if (envToken) {
    return { origin: 'env', current: async () => envToken, refresh: async () => null };
  }

  const stored = await deps.readStored(org);
  if (stored) return refreshingSource('stored', stored, org, apiUrl, deps);

  if (minted !== null && minted.org === org) return refreshingSource('minted', minted.token, org, apiUrl, deps);

  if (!deps.flyTokenSource()) {
    throw new SpriteTokenError('no-sprite-token', `No Sprites token for organization ${org}. ${SPRITE_TOKEN_FIX}`);
  }
  let token: string;
  try {
    token = await performMint(org, apiUrl, deps);
  } catch (error) {
    throw new SpriteTokenError('no-sprite-token', `No Sprites token for organization ${org}: ${(error as Error).message}. ${SPRITE_TOKEN_FIX}`);
  }
  return refreshingSource('minted', token, org, apiUrl, deps);
}

/**
 * Whether any token source could work, with no network: the env variable is
 * set, a token file for the org exists, or a Fly login is on disk.
 */
export function hasSpriteTokenSource(remote: RemoteConfig | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const { org, envName } = settings(remote);
  if (env[envName]?.trim()) return true;
  const path = spriteTokenPath();
  if (existsSync(path)) {
    try {
      if (parseTokenFile(readFileSync(path, 'utf8'), org)) return true;
    } catch {
      // Unreadable file: fall through to the Fly login.
    }
  }
  return Boolean(env.FLY_API_TOKEN?.trim()) || readStoredFlyTokenSync() !== undefined;
}

/** Test seam: no production caller; resets the shared mint state. */
export function _resetSpriteTokenStateForTests(): void {
  minted = null;
  inflight = null;
  failedAt = null;
}
