/**
 * FCM HTTP v1 delivery: the service-account access token and the data-only message (PRD PAN-4830
 * WI-5, FR-6, FR-7, FR-8, D-11, NFR-1).
 *
 * The message has a `data` map and no `notification` key, so Android hands it to the app's
 * FirebaseMessagingService even when the app is closed; the app opens the sealed blob. The access
 * token comes from service-account.ts. Never log the token or `sealed`.
 */
import type { PushUrgency } from '../../../../packages/contracts/src/connect.ts';
import type { FcmConfig, PushRequest, SendResult } from './config.ts';
import { fetchWithTimeout } from './http.ts';
import type { GoogleTokenResult } from './service-account.ts';
import { GoogleTokenCache, SERVICE_ACCOUNT_TOKEN_URL, TOKEN_EARLY_REFRESH_MS } from './service-account.ts';

export const FCM_TOKEN_URL = SERVICE_ACCOUNT_TOKEN_URL;
export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
export const FCM_TOKEN_EARLY_REFRESH_MS = TOKEN_EARLY_REFRESH_MS;

export type FcmTokenResult = GoogleTokenResult;

/** Access tokens per service account. Tests pass a fresh instance; production shares one per isolate. */
export class FcmTokenCache extends GoogleTokenCache {
  constructor() {
    super(FCM_SCOPE, 'fcm');
  }
}

export const sharedFcmTokens = new FcmTokenCache();

/** The whole FCM message (FR-6): data-only, so no `notification` key. */
export function fcmBody(token: string, sealed: string, urgency: PushUrgency, collapseId: string) {
  return {
    message: {
      token,
      data: { s: sealed },
      android: { priority: urgency === 'high' ? 'HIGH' : 'NORMAL', ttl: '3600s', collapse_key: collapseId },
    },
  };
}

/** FCM's "this token will never work again" marker, in `error.details[].errorCode`. */
async function isUnregistered(res: Response): Promise<boolean> {
  try {
    const body = (await res.json()) as { error?: { details?: unknown } } | null;
    const details = body?.error?.details;
    return Array.isArray(details) && details.some((d) => typeof d === 'object' && d !== null && (d as { errorCode?: unknown }).errorCode === 'UNREGISTERED');
  } catch {
    return false;
  }
}

export async function sendFcm(
  req: PushRequest,
  opts: { config: FcmConfig; fetch: typeof fetch; now: () => number; tokens?: FcmTokenCache },
): Promise<SendResult> {
  const tokens = opts.tokens ?? sharedFcmTokens;
  const access = await tokens.get(opts.config, opts.fetch, opts.now());
  if (!access.ok) return { kind: 'failed', detail: access.detail };
  let res: Response;
  try {
    res = await fetchWithTimeout(opts.fetch, `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(opts.config.projectId)}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${access.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(fcmBody(req.registration.token, req.sealed, req.urgency, req.collapseId)),
    });
  } catch {
    return { kind: 'retryable', detail: 'fcm_network' };
  }
  if (res.status === 200) return { kind: 'delivered' };
  if (res.status === 404 || (await isUnregistered(res))) return { kind: 'gone' };
  if (res.status === 401) {
    tokens.drop(opts.config.clientEmail);
    return { kind: 'failed', detail: 'fcm_401' };
  }
  if (res.status >= 500) return { kind: 'retryable', detail: `fcm_${res.status}` };
  return { kind: 'failed', detail: `fcm_${res.status}` };
}
