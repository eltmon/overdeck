/**
 * PAN-8197: one request to a Google API with the sign-in of one connection. The long-lived token is read from its file, and the short
 * one is kept in memory. Both go to Google only. An error has a code and nothing of the request or of the answer.
 */
import { createHash } from 'node:crypto';

import { getManagedBotApp, type ManagedBotAppRecord, noteManagedBotApp } from '../../../../lib/overdeck/managed-bot-app-records.js';
import { readAppSecret, readAppToken, removeAppSecret, writeAppToken } from '../../../../lib/overdeck/managed-bot-app-secrets.js';
import { withNetworkLane, currentNetworkLane } from '../../../../lib/network/network-call.js';
import { messengerRequest, type MessengerResponse } from './messengers-http.js';
import { MessengerError } from './messengers-door.js';

export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const LIMIT_MS = 30_000;
/** Renewed this long before Google ends it. */
const EARLY_MS = 60_000;

/**
 * `signed-out`: the sign-in of this connection is over. `changed`: the target is another one than the request was made for. `api-off`: the
 * API is not turned on in the project of the client. `unsure`: a write went out and no answer came.
 */
export type GoogleErrorCode = 'signed-out' | 'missing' | 'changed' | 'busy' | 'api-off' | 'refused' | 'unreachable' | 'unsure';

export class GoogleError extends Error {
  override readonly name = 'GoogleError';
  constructor(readonly code: GoogleErrorCode) {
    super(`google: ${code}`);
  }
}

export interface GoogleTokens {
  readonly access_token?: unknown;
  readonly refresh_token?: unknown;
  readonly expires_in?: unknown;
  readonly scope?: unknown;
  readonly id_token?: unknown;
  readonly error?: unknown;
}

export interface GoogleRequest {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly body?: unknown;
  /** The etag the target must still have. */
  readonly ifMatch?: string;
  readonly maxBytes?: number;
}

const jsonOf = (bytes: Buffer): Record<string, unknown> => {
  if (bytes.length === 0) return {};
  const value = JSON.parse(bytes.toString('utf8')) as unknown;
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
};

/** The fixed words with which Google says why it refuses. */
function reasonsOf(bytes: Buffer): string {
  try {
    const { status, errors, details } = (jsonOf(bytes)['error'] ?? {}) as { status?: unknown; errors?: Array<{ reason?: unknown }>; details?: Array<{ reason?: unknown }> };
    return [status, ...(errors ?? []).map(({ reason }) => reason), ...(details ?? []).map(({ reason }) => reason)].join(' ');
  } catch {
    return '';
  }
}

export class GoogleClientOf {
  private readonly tokens = new Map<string, { readonly access: string; readonly from: string; readonly untilMs: number }>();

  constructor(private readonly fetchFn: typeof fetch, private readonly now: () => number) {}

  private async send(url: string, init: Omit<Parameters<typeof messengerRequest>[2], 'label' | 'limitMs'>): Promise<MessengerResponse> {
    try {
      return await messengerRequest(this.fetchFn, url, { label: 'Google', limitMs: LIMIT_MS, lane: currentNetworkLane() ?? 'foreground', ...init });
    } catch (error) {
      throw new GoogleError(error instanceof MessengerError && error.code === 'unsure' ? 'unsure' : 'unreachable');
    }
  }

  /** Asks the token address. Null when Google says that the code or the sign-in is over. */
  async token(fields: Record<string, string>): Promise<GoogleTokens | null> {
    const client = await readAppSecret('google');
    if (!client) throw new GoogleError('signed-out');
    const answer = await this.send(GOOGLE_TOKEN_URL, {
      method: 'POST', isWrite: false, headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...fields }).toString(),
    });
    if (answer.status === 429 || answer.status >= 500) throw new GoogleError('unreachable');
    let tokens: GoogleTokens;
    try {
      tokens = jsonOf(answer.bytes);
    } catch {
      throw new GoogleError('unreachable');
    }
    // `invalid_grant`: taken back, expired, or used already. `invalid_client`: the client was deleted or has another secret.
    if (answer.status >= 400) return null;
    return tokens;
  }

  /** Marks this one connection, and no other. */
  private signedOut(app: ManagedBotAppRecord): GoogleError {
    this.tokens.delete(app.id);
    if (getManagedBotApp(app.id)?.state === 'connected') noteManagedBotApp(app.id, { state: 'signed-out' });
    return new GoogleError('signed-out');
  }

  private async accessTo(app: ManagedBotAppRecord): Promise<string> {
    const refresh = await readAppToken(app.id);
    if (refresh === null) throw this.signedOut(app);
    const from = createHash('sha256').update(refresh).digest('hex');
    const known = this.tokens.get(app.id);
    if (known?.from === from && known.untilMs > this.now()) return known.access;
    const tokens = await this.token({ grant_type: 'refresh_token', refresh_token: refresh });
    if (tokens === null || typeof tokens.access_token !== 'string') throw this.signedOut(app);
    const isRenewed = typeof tokens.refresh_token === 'string' && tokens.refresh_token !== refresh;
    // Not when it was disconnected meanwhile: then its file is gone for good.
    if (isRenewed && getManagedBotApp(app.id)) {
      await writeAppToken(app.id, tokens.refresh_token as string);
      // It can end while the file is written. Whoever comes last deletes it.
      if (!getManagedBotApp(app.id)) await removeAppSecret(app.id);
    }
    const lasts = typeof tokens.expires_in === 'number' ? tokens.expires_in * 1_000 : 0;
    this.tokens.set(app.id, { access: tokens.access_token, from: isRenewed ? createHash('sha256').update(tokens.refresh_token as string).digest('hex') : from, untilMs: this.now() + lasts - EARLY_MS });
    return tokens.access_token;
  }

  /** Whose Drive this short token opens, for a sign-in that does not say it. */
  async addressOfDrive(access: string): Promise<string | null> {
    const { status, bytes } = await this.send('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', { method: 'GET', isWrite: false, headers: { authorization: `Bearer ${access}` } });
    if (status === 403 && /accessNotConfigured|SERVICE_DISABLED/.test(reasonsOf(bytes))) throw new GoogleError('api-off');
    if (status >= 400) return null;
    try {
      const { user } = jsonOf(bytes) as { user?: { emailAddress?: unknown } };
      return typeof user?.emailAddress === 'string' ? user.emailAddress : null;
    } catch {
      return null;
    }
  }

  forget(appId: string): void {
    this.tokens.delete(appId);
  }

  async bytes(app: ManagedBotAppRecord, url: string, { method = 'GET', body, ifMatch, maxBytes }: GoogleRequest = {}): Promise<Buffer> {
    const isWrite = method !== 'GET';
    for (let tries = 0; ; tries += 1) {
      const access = await this.accessTo(app);
      const answer = await this.send(url, {
        method, isWrite, maxBytes,
        headers: { authorization: `Bearer ${access}`, ...(ifMatch === undefined ? {} : { 'if-match': ifMatch }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const { status } = answer;
      if (status < 400) return answer.bytes;
      if (status === 401) {
        // Google refused the short token, so nothing was done. One more try with a new one.
        this.tokens.delete(app.id);
        if (tries === 0) continue;
        throw this.signedOut(app);
      }
      const reasons = status === 403 ? reasonsOf(answer.bytes) : '';
      if (/accessNotConfigured|SERVICE_DISABLED/.test(reasons)) throw new GoogleError('api-off');
      if (status === 429 || /rateLimit|RESOURCE_EXHAUSTED/i.test(reasons)) throw new GoogleError('busy');
      if (status === 404 || status === 410) throw new GoogleError('missing');
      if (status === 409 || status === 412) throw new GoogleError('changed');
      if (status >= 500) throw new GoogleError(isWrite ? 'unsure' : 'unreachable');
      throw new GoogleError('refused');
    }
  }

  async json<T = Record<string, unknown>>(app: ManagedBotAppRecord, url: string, request: GoogleRequest = {}): Promise<T> {
    const bytes = await this.bytes(app, url, request);
    try {
      return jsonOf(bytes) as T;
    } catch {
      throw new GoogleError((request.method ?? 'GET') === 'GET' ? 'unreachable' : 'unsure');
    }
  }
}

/** Nobody waits for it. */
export const inBackground = <T>(run: () => T): T => withNetworkLane('background', run);
