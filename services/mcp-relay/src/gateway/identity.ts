// PAN-6243 WI-11 (FR-2): the overdeck.ai account service's side of a gateway
// sign-in, built to S-A's contract (#6242). The browser goes to
// GET <account>/auth/mcp-gateway with a PKCE S256 challenge; the account
// service returns a code to <origin>/oauth/account-callback, which the gateway
// redeems at POST <account>/v1/mcp-gateway/identity with its bearer secret.
// Nothing from the response is logged.

import { createHash } from 'node:crypto';
import type { GatewayIdentity, IdentityClient, IdentityResult } from './context.ts';

export const IDENTITY_TIMEOUT_MS = 10_000;

/** PKCE S256: b64u(SHA-256(verifier)). */
export function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function identityOf(body: unknown): GatewayIdentity | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const { userId, githubLogin, email, emailVerified } = body as Record<string, unknown>;
  if (typeof userId !== 'string' || userId.length < 1 || userId.length > 128) return null;
  if (typeof githubLogin !== 'string' || githubLogin.length > 64) return null;
  if (typeof email !== 'string' || email.length < 3 || email.length > 254 || !email.includes('@')) return null;
  if (emailVerified !== true) return null;
  return { userId, githubLogin, email };
}

export function createIdentityClient(opts: {
  accountUrl: string;
  secret: string;
  origin: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): IdentityClient {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? IDENTITY_TIMEOUT_MS;
  const callback = `${opts.origin}/oauth/account-callback`;

  async function redeemOnce(code: string, codeVerifier: string, signal: AbortSignal): Promise<IdentityResult> {
    const response = await fetchFn(`${opts.accountUrl}/v1/mcp-gateway/identity`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.secret}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({ code, code_verifier: codeVerifier, redirect_uri: callback }).toString(),
      redirect: 'manual',
      signal,
    });
    const body: unknown = await response.json().catch(() => null);
    if (response.status === 200) {
      const identity = identityOf(body);
      return identity === null ? { ok: false, reason: 'unavailable' } : { ok: true, identity };
    }
    if (response.status === 400) {
      const error = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).error : undefined;
      return { ok: false, reason: error === 'access_denied' ? 'access_denied' : 'invalid_grant' };
    }
    return { ok: false, reason: 'unavailable' };
  }

  return {
    startUrl(flowId, codeChallenge) {
      const query = new URLSearchParams({
        redirect_uri: callback,
        state: flowId,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });
      return `${opts.accountUrl}/auth/mcp-gateway?${query.toString()}`;
    },

    async redeem(code, codeVerifier) {
      // AbortController + setTimeout, not AbortSignal.timeout, so fake timers apply.
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<IdentityResult>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ ok: false, reason: 'unavailable' });
        }, timeoutMs);
      });
      try {
        return await Promise.race([
          redeemOnce(code, codeVerifier, controller.signal).catch((): IdentityResult => ({ ok: false, reason: 'unavailable' })),
          timedOut,
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
