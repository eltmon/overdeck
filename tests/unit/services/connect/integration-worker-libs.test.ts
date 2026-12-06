import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LinearConfig } from '../../../../services/connect/src/env.ts';
import {
  appIdentity,
  createActivity,
  exchangeCode,
  graphql,
  LINEAR_APP_SCOPES,
  LINEAR_GRAPHQL_URL,
  LINEAR_REVOKE_URL,
  LINEAR_TOKEN_URL,
  LinearGraphqlError,
  LinearOAuthError,
  LinearUnauthorized,
  LinearUnavailable,
  refreshTokens,
  revokeToken,
  viewerIdentity,
  type LinearApiContext,
} from '../../../../services/connect/src/integrations/linear-api.ts';
import {
  decryptToken,
  encryptToken,
  parseTokenKeys,
  TokenDecryptError,
  type TokenKeySet,
} from '../../../../services/connect/src/integrations/token-crypto.ts';

function keyB64(fill: number, length = 32): string {
  return Buffer.alloc(length, fill).toString('base64');
}

function keys(raw: string): TokenKeySet {
  const parsed = parseTokenKeys(raw);
  if (parsed === null) throw new Error(`test key set did not parse: ${raw}`);
  return parsed;
}

const AAD = 'linear:ws-1:access';
const TOKEN = 'lin_oauth_plaintext_access_token_value';

/** Flips one byte of the ciphertext part of a stored value. */
function tamper(stored: string): string {
  const [id, iv, ct] = stored.split('.') as [string, string, string];
  const bytes = Buffer.from(ct, 'base64');
  bytes[0] = (bytes[0] ?? 0) ^ 0x01;
  return `${id}.${iv}.${bytes.toString('base64')}`;
}

describe('token-crypto (PAN-6140 WI-3)', () => {
  it('round-trips a token under the first key and never stores the plaintext', async () => {
    const set = keys(`k1:${keyB64(1)}`);
    const stored = await encryptToken(set, TOKEN, AAD);
    expect(stored).toMatch(/^k1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
    expect(stored).not.toContain(TOKEN);
    expect(Buffer.from(stored.split('.')[2] ?? '', 'base64').toString('latin1')).not.toContain(TOKEN);
    expect(await decryptToken(set, stored, AAD)).toEqual({ plaintext: TOKEN, stale: false });
  });

  it('uses the injected randomBytes for a 12-byte IV', async () => {
    const set = keys(`k1:${keyB64(1)}`);
    const requested: number[] = [];
    const stored = await encryptToken(set, TOKEN, AAD, (n) => {
      requested.push(n);
      return new Uint8Array(n).fill(7);
    });
    expect(requested).toEqual([12]);
    expect(stored.split('.')[1]).toBe(Buffer.alloc(12, 7).toString('base64'));
  });

  it('throws TokenDecryptError when the AAD differs', async () => {
    const set = keys(`k1:${keyB64(1)}`);
    const stored = await encryptToken(set, TOKEN, AAD);
    await expect(decryptToken(set, stored, 'linear:ws-1:refresh')).rejects.toBeInstanceOf(TokenDecryptError);
    await expect(decryptToken(set, stored, 'linear:ws-2:access')).rejects.toBeInstanceOf(TokenDecryptError);
  });

  it('throws TokenDecryptError when one ciphertext byte is changed', async () => {
    const set = keys(`k1:${keyB64(1)}`);
    const stored = await encryptToken(set, TOKEN, AAD);
    await expect(decryptToken(set, tamper(stored), AAD)).rejects.toBeInstanceOf(TokenDecryptError);
  });

  it('throws TokenDecryptError for an unknown key id or a malformed value', async () => {
    const stored = await encryptToken(keys(`k1:${keyB64(1)}`), TOKEN, AAD);
    await expect(decryptToken(keys(`k2:${keyB64(2)}`), stored, AAD)).rejects.toBeInstanceOf(TokenDecryptError);
    const set = keys(`k1:${keyB64(1)}`);
    for (const bad of ['', 'k1', 'k1.abc', `k1.${keyB64(0, 11)}.AAAA`, `${stored}.extra`, 'k1.!!!!.AAAA']) {
      await expect(decryptToken(set, bad, AAD), bad).rejects.toBeInstanceOf(TokenDecryptError);
    }
  });

  it('decrypts a value from a rotated-out key with stale: true', async () => {
    const stored = await encryptToken(keys(`k2:${keyB64(2)},k1:${keyB64(1)}`), TOKEN, AAD);
    expect(stored.startsWith('k2.')).toBe(true);
    const rotated = keys(`k3:${keyB64(3)},k2:${keyB64(2)},k1:${keyB64(1)}`);
    expect(await decryptToken(rotated, stored, AAD)).toEqual({ plaintext: TOKEN, stale: true });
    const reEncrypted = await encryptToken(rotated, TOKEN, AAD);
    expect(reEncrypted.startsWith('k3.')).toBe(true);
    expect(await decryptToken(rotated, reEncrypted, AAD)).toEqual({ plaintext: TOKEN, stale: false });
  });

  it('parses a well-formed key set in order, trimming spaces around entries', () => {
    const set = parseTokenKeys(` k3:${keyB64(3)} , k2:${keyB64(2)}`);
    expect(set?.map((key) => key.id)).toEqual(['k3', 'k2']);
    expect(set?.[0].raw).toEqual(new Uint8Array(32).fill(3));
  });

  it('returns null for any malformed entry', () => {
    const good = `k1:${keyB64(1)}`;
    for (const raw of [
      '',
      ' ',
      `${good},`,
      `K1:${keyB64(1)}`,
      `k-1:${keyB64(1)}`,
      `${'a'.repeat(17)}:${keyB64(1)}`,
      `:${keyB64(1)}`,
      'k1',
      `k1:${keyB64(1, 31)}`,
      `k1:${keyB64(1, 33)}`,
      `k1:${keyB64(1).replace(/=+$/, '')}`,
      `k1:${keyB64(0xfb).replace(/\+/g, '-').replace(/\//g, '_')}`,
      `${good},k1:${keyB64(2)}`,
    ]) {
      expect(parseTokenKeys(raw), raw).toBeNull();
    }
  });
});

const CONFIG: LinearConfig = {
  clientId: 'client-id-value',
  clientSecret: 'client-secret-value',
  webhookSecret: 'webhook-secret-value',
  tokenKeysRaw: `k1:${keyB64(1)}`,
};

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  signal: AbortSignal | null;
}

/** A stub fetch answering each request with the next response, recording what was sent. */
function stubFetch(...answers: Array<Response | Error>): { ctx: LinearApiContext; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    sent.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
      signal: init?.signal ?? null,
    });
    const next = answers.shift();
    if (next === undefined) throw new Error('unexpected request');
    if (next instanceof Error) throw next;
    return next;
  };
  return { ctx: { fetch: fetchStub as typeof fetch, config: CONFIG }, sent };
}

function jsonAnswer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const TOKEN_ANSWER = { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 86399, token_type: 'Bearer', scope: 'read' };

describe('linear-api (PAN-6140 WI-4)', () => {
  it('exports the Linear agent scopes', () => {
    expect(LINEAR_APP_SCOPES).toBe('read,write,app:assignable,app:mentionable');
  });

  it('exchangeCode sends a form-encoded authorization_code POST and returns the tokens', async () => {
    const { ctx, sent } = stubFetch(jsonAnswer(TOKEN_ANSWER));
    expect(await exchangeCode(ctx, 'code-1', 'https://connect.test/i/linear/callback')).toEqual({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresIn: 86399,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe('https://api.linear.app/oauth/token');
    expect(sent[0]?.url).toBe(LINEAR_TOKEN_URL);
    expect(sent[0]?.method).toBe('POST');
    expect(sent[0]?.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(sent[0]?.body))).toEqual({
      grant_type: 'authorization_code',
      code: 'code-1',
      redirect_uri: 'https://connect.test/i/linear/callback',
      client_id: 'client-id-value',
      client_secret: 'client-secret-value',
    });
  });

  it('exchangeCode throws LinearOAuthError on a 4xx and LinearUnavailable on a 5xx', async () => {
    const refused = stubFetch(jsonAnswer({ error: 'invalid_grant' }, 400));
    const err = await exchangeCode(refused.ctx, 'code-1', 'https://r').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearOAuthError);
    expect((err as LinearOAuthError).code).toBe('invalid_grant');
    expect((err as Error).message).not.toContain('code-1');

    const down = stubFetch(new Response('nope', { status: 502 }));
    await expect(exchangeCode(down.ctx, 'code-1', 'https://r')).rejects.toBeInstanceOf(LinearUnavailable);
  });

  it('refreshTokens sends a form-encoded refresh_token POST and returns the new tokens', async () => {
    const { ctx, sent } = stubFetch(jsonAnswer({ ...TOKEN_ANSWER, access_token: 'access-2', refresh_token: 'refresh-2' }));
    expect(await refreshTokens(ctx, 'refresh-1')).toEqual({ accessToken: 'access-2', refreshToken: 'refresh-2', expiresIn: 86399 });
    expect(sent[0]?.url).toBe(LINEAR_TOKEN_URL);
    expect(sent[0]?.method).toBe('POST');
    expect(sent[0]?.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(sent[0]?.body))).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      client_id: 'client-id-value',
      client_secret: 'client-secret-value',
    });
  });

  it('refreshTokens answers invalid_grant on 400 and 401', async () => {
    for (const status of [400, 401]) {
      const { ctx } = stubFetch(jsonAnswer({ error: 'invalid_grant' }, status));
      expect(await refreshTokens(ctx, 'refresh-1'), String(status)).toEqual({ error: 'invalid_grant' });
    }
  });

  it('refreshTokens throws LinearUnavailable on a 5xx, a network error or a malformed answer', async () => {
    for (const answer of [new Response('busy', { status: 503 }), new TypeError('network down'), jsonAnswer({ access_token: 'a' })]) {
      const { ctx } = stubFetch(answer);
      await expect(refreshTokens(ctx, 'refresh-1')).rejects.toBeInstanceOf(LinearUnavailable);
    }
  });

  it('revokeToken posts the token form-encoded and never throws', async () => {
    const { ctx, sent } = stubFetch(new Response(null, { status: 200 }));
    await revokeToken(ctx, 'access-1');
    expect(sent[0]?.url).toBe(LINEAR_REVOKE_URL);
    expect(sent[0]?.method).toBe('POST');
    expect(sent[0]?.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(new URLSearchParams(sent[0]?.body).get('token')).toBe('access-1');

    await expect(revokeToken(stubFetch(new TypeError('down')).ctx, 't')).resolves.toBeUndefined();
    await expect(revokeToken(stubFetch(new Response('', { status: 500 })).ctx, 't')).resolves.toBeUndefined();
  });

  it('graphql posts JSON with a bearer token and returns data', async () => {
    const { ctx, sent } = stubFetch(jsonAnswer({ data: { viewer: { id: 'u1' } } }));
    expect(await graphql(ctx, 'access-1', 'query { viewer { id } }', { a: 1 })).toEqual({ viewer: { id: 'u1' } });
    expect(sent[0]?.url).toBe(LINEAR_GRAPHQL_URL);
    expect(sent[0]?.method).toBe('POST');
    expect(sent[0]?.headers.get('content-type')).toBe('application/json');
    expect(sent[0]?.headers.get('authorization')).toBe('Bearer access-1');
    expect(JSON.parse(sent[0]?.body ?? '')).toEqual({ query: 'query { viewer { id } }', variables: { a: 1 } });
  });

  it('graphql throws LinearGraphqlError on errors and LinearUnavailable on a 5xx', async () => {
    await expect(graphql(stubFetch(jsonAnswer({ errors: [{ message: 'boom' }] })).ctx, 't', 'q')).rejects.toBeInstanceOf(LinearGraphqlError);
    await expect(graphql(stubFetch(new Response('', { status: 500 })).ctx, 't', 'q')).rejects.toBeInstanceOf(LinearUnavailable);
  });

  it('viewerIdentity and appIdentity read the viewer and its organization', async () => {
    const viewer = { id: 'user-1', name: 'Ada', organization: { id: 'org-1', name: 'Acme' } };
    const { ctx, sent } = stubFetch(jsonAnswer({ data: { viewer } }), jsonAnswer({ data: { viewer: { id: 'app-1', organization: viewer.organization } } }));
    expect(await viewerIdentity(ctx, 'user-token')).toEqual(viewer);
    expect(await appIdentity(ctx, 'app-token')).toEqual({ appUserId: 'app-1', organization: { id: 'org-1', name: 'Acme' } });
    expect(sent.map((s) => s.headers.get('authorization'))).toEqual(['Bearer user-token', 'Bearer app-token']);
    await expect(viewerIdentity(stubFetch(jsonAnswer({ data: { viewer: { id: 'u' } } })).ctx, 't')).rejects.toBeInstanceOf(LinearUnavailable);
  });

  it('createActivity sends agentActivityCreate with the session, content and ephemeral flag', async () => {
    const { ctx, sent } = stubFetch(jsonAnswer({ data: { agentActivityCreate: { success: true } } }));
    await createActivity(ctx, 'app-token', 'session-1', { type: 'thought', body: 'Working on it' }, true);
    const sentBody = JSON.parse(sent[0]?.body ?? '') as { query: string; variables: unknown };
    expect(sentBody.query).toContain('agentActivityCreate');
    expect(sentBody.variables).toEqual({ input: { agentSessionId: 'session-1', content: { type: 'thought', body: 'Working on it' }, ephemeral: true } });
    expect(sent[0]?.headers.get('authorization')).toBe('Bearer app-token');

    const failed = stubFetch(jsonAnswer({ data: { agentActivityCreate: { success: false } } }));
    await expect(createActivity(failed.ctx, 't', 's', { type: 'error', body: 'x' })).rejects.toBeInstanceOf(LinearGraphqlError);
  });

  it('createActivity throws LinearUnauthorized when GraphQL answers 401', async () => {
    const { ctx } = stubFetch(jsonAnswer({ errors: [{ message: 'Authentication required' }] }, 401));
    await expect(createActivity(ctx, 'dead-token', 'session-1', { type: 'response', body: 'hi' })).rejects.toBeInstanceOf(LinearUnauthorized);
  });

  describe('timeout', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A fetch that never answers on its own, rejecting only when its signal aborts. */
    function hangingFetch(): { ctx: LinearApiContext; signals: AbortSignal[] } {
      const signals: AbortSignal[] = [];
      const fetchStub = (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          signals.push(signal);
          signal.addEventListener('abort', () => reject(signal.reason));
        });
      return { ctx: { fetch: fetchStub as typeof fetch, config: CONFIG }, signals };
    }

    it('aborts a request that never answers after 5 s', async () => {
      const { ctx, signals } = hangingFetch();
      const pending = refreshTokens(ctx, 'refresh-1');
      const outcome = pending.then(() => 'resolved', (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(signals[0]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const err = await outcome;
      expect(signals[0]?.aborted).toBe(true);
      expect(err).toBeInstanceOf(LinearUnavailable);
      expect((err as Error).message).toBe('Linear request timed out');
    });

    it('aborts a GraphQL call that never answers after 5 s', async () => {
      const { ctx, signals } = hangingFetch();
      const outcome = createActivity(ctx, 't', 's', { type: 'thought', body: 'x' }).then(() => 'resolved', (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(signals[0]?.aborted).toBe(true);
      expect(await outcome).toBeInstanceOf(LinearUnavailable);
    });

    it('clears the timer when the request answers', async () => {
      const { ctx } = stubFetch(jsonAnswer(TOKEN_ANSWER));
      await refreshTokens(ctx, 'refresh-1');
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
