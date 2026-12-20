/**
 * Trades the one-time code of a new GitHub App for its credentials (PAN-6896 WI-6).
 *
 * The code, the key and the webhook secret appear only in a successful result. A failure names a
 * reason and a status, never the code or what GitHub wrote (NFR-1).
 */

import { withGitHubTimeout } from './github-app-auth.js';
import { isGitHubLogin } from './github-app-manifest.js';
import { withGitHubCaller } from './github-quota/caller-context.js';
import { appAuthFetch } from './github-quota/rest-meter.js';

/** Waits before the second and the third attempt. */
const RETRY_DELAYS_MS = [1_000, 3_000];

export type ExchangeResult =
  | {
    ok: true;
    app: {
      appId: string;
      slug: string;
      privateKey: string;
      webhookSecret: string;
      htmlUrl: string;
      owner: { login: string; type: 'User' | 'Organization' };
    };
  }
  | { ok: false; reason: 'bad-code' | 'refused' | 'unreachable' | 'bad-answer'; status: number | null; slug: string | null };

function readAnswer(body: unknown, status: number): ExchangeResult {
  const answer = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const slug = typeof answer.slug === 'string' && /^[a-z0-9-]+$/.test(answer.slug) ? answer.slug : null;
  const owner = (answer.owner ?? {}) as { login?: unknown; type?: unknown };
  if (
    slug === null
    || typeof answer.id !== 'number' || !Number.isSafeInteger(answer.id) || answer.id <= 0
    || typeof answer.pem !== 'string' || !answer.pem.startsWith('-----BEGIN')
    || typeof answer.webhook_secret !== 'string' || answer.webhook_secret === ''
    || typeof owner.login !== 'string' || !isGitHubLogin(owner.login)
  ) {
    return { ok: false, reason: 'bad-answer', status, slug };
  }
  return {
    ok: true,
    app: {
      appId: String(answer.id),
      slug,
      privateKey: answer.pem,
      webhookSecret: answer.webhook_secret,
      htmlUrl: `https://github.com/apps/${slug}`,
      owner: { login: owner.login, type: owner.type === 'Organization' ? 'Organization' : 'User' },
    },
  };
}

async function requestConversion(code: string, fetchImpl?: typeof fetch): Promise<{ status: number; body: unknown }> {
  return withGitHubTimeout('POST app manifest conversion', async (signal) => {
    const response = await appAuthFetch(
      `/app-manifests/${code}/conversions`,
      { method: 'POST', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'overdeck' }, signal },
      fetchImpl,
    );
    if (!response.ok) return { status: response.status, body: null };
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: response.status, body: null };
    }
  });
}

/** Retries only when GitHub could not be reached or had a fault of its own. */
export async function exchangeManifestCode(code: string, deps: { fetchImpl?: typeof fetch } = {}): Promise<ExchangeResult> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(code)) return { ok: false, reason: 'bad-code', status: null, slug: null };
  return withGitHubCaller('ui', async () => {
    for (let attempt = 0; ; attempt += 1) {
      let status: number | null = null;
      try {
        const answer = await requestConversion(code, deps.fetchImpl);
        status = answer.status;
        if (status >= 200 && status < 300) return readAnswer(answer.body, status);
        if (status < 500) return { ok: false, reason: 'refused', status, slug: null };
      } catch {
        // No answer. The error can name the URL, which holds the code, so it goes no further.
      }
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined) return { ok: false, reason: 'unreachable', status, slug: null };
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  });
}
