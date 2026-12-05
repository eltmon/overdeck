/**
 * plan-usage/kimi.ts — the Kimi Code plan-usage collector (PAN-6055 WI-6).
 *
 * Credential order (D-2): the Kimi Code OAuth `access_token` from
 * `~/.kimi/credentials/kimi-code.json` while `expires_at` (epoch seconds) is
 * in the future; otherwise `api_keys.kimi` from `config.yaml`. With the Kimi
 * Code sign-in, the base URL comes from `~/.kimi/config.toml`
 * `[providers."managed:kimi-code"] base_url` when it is https, default
 * `https://api.kimi.com/coding/v1`. Overdeck's own `api_keys.kimi` always
 * goes to the default URL: another tool's config never decides where
 * Overdeck's key is sent. Request: `GET <base>/usages` with
 * a bearer token. The collector never refreshes the OAuth token.
 *
 * Mapping: top-level `usage` `{ limit, used?, remaining?, resetTime }` is the
 * weekly window; each `limits[]` entry `{ window: { duration, timeUnit },
 * detail: { limit, used?, remaining?, resetTime } }` is a window of that
 * length. `used` falls back to `limit − remaining`; values may be numeric
 * strings. A reply with neither `usage` nor `limits` reports no limits,
 * except when the OAuth sign-in has expired, which is the actionable message.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseToml } from '@iarna/toml';
import type { PlanUsageWindow } from '@overdeck/contracts';

import {
  durationWindow,
  errorAccount,
  fetchJson,
  httpFailure,
  isoFromEpochOrIso,
  notConfigured,
  numberOf,
  okAccount,
  percentOf,
  recordOf,
  thrownFailure,
  unavailableAccount,
  windowFromDuration,
  type AccountBase,
  type CollectedAccount,
  type CollectorContext,
  type PlanUsageCollector,
} from './collector.js';
import { configApiKey } from './config-keys.js';

export const KIMI_DEFAULT_BASE_URL = 'https://api.kimi.com/coding/v1';
const SIGN_IN_EXPIRED = 'Sign-in expired — open Kimi Code to refresh it';
const KEY_REJECTED = 'Kimi Code key rejected';

interface KimiOAuth {
  accessToken: string | null;
  expiresAtMs: number | null;
}

async function readOAuth(home: string): Promise<KimiOAuth | null> {
  try {
    const parsed = recordOf(JSON.parse(await readFile(join(home, '.kimi', 'credentials', 'kimi-code.json'), 'utf8')));
    if (!parsed) return null;
    const token = typeof parsed['access_token'] === 'string' && parsed['access_token'] !== '' ? parsed['access_token'] : null;
    const expiresAt = numberOf(parsed['expires_at']);
    return { accessToken: token, expiresAtMs: expiresAt === null ? null : expiresAt * 1000 };
  } catch {
    return null;
  }
}

async function readBaseUrl(home: string): Promise<string> {
  try {
    const toml = parseToml(await readFile(join(home, '.kimi', 'config.toml'), 'utf8'));
    const provider = recordOf(recordOf(toml['providers'])?.['managed:kimi-code']);
    const baseUrl = provider?.['base_url'];
    if (typeof baseUrl === 'string' && /^https:\/\//.test(baseUrl)) return baseUrl.replace(/\/+$/, '');
  } catch {
    // Missing or unparseable config.toml keeps the default.
  }
  return KIMI_DEFAULT_BASE_URL;
}

function resetOf(detail: Record<string, unknown>): string | null {
  return isoFromEpochOrIso(detail['resetTime'] ?? detail['reset_time'] ?? detail['resetAt'] ?? detail['reset_at']);
}

/** used, or limit − remaining. */
function usedPercentOf(detail: Record<string, unknown>): number | null {
  const limit = numberOf(detail['limit']);
  const used = numberOf(detail['used']);
  const remaining = numberOf(detail['remaining']);
  if (used !== null) return percentOf(used, limit);
  if (limit !== null && remaining !== null) return percentOf(limit - remaining, limit);
  return null;
}

function minutesOf(window: Record<string, unknown>): number | null {
  const duration = numberOf(window['duration']);
  const unit = typeof window['timeUnit'] === 'string' ? window['timeUnit'].toUpperCase() : '';
  if (duration === null || duration <= 0) return null;
  if (unit.endsWith('MINUTE')) return duration;
  if (unit.endsWith('HOUR')) return duration * 60;
  if (unit.endsWith('DAY')) return duration * 1440;
  return null;
}

export interface KimiUsageReading {
  windows: PlanUsageWindow[];
  plan: string | null;
}

/** The windows in a `/usages` body; null when the body reports no limits at all. */
export function parseKimiUsages(body: unknown): KimiUsageReading | null {
  const root = recordOf(body);
  if (!root) return null;
  const usage = recordOf(root['usage']);
  const limits = Array.isArray(root['limits']) ? root['limits'] : null;
  if (!usage && !limits) return null;
  const windows: PlanUsageWindow[] = [];
  if (usage) {
    const percent = usedPercentOf(usage);
    if (percent !== null) windows.push(windowFromDuration('weekly', 'Weekly', 'Wk', percent, resetOf(usage), 10080));
  }
  for (const entry of limits ?? []) {
    const limit = recordOf(entry);
    const window = recordOf(limit?.['window']);
    const detail = recordOf(limit?.['detail']);
    if (!window || !detail) continue;
    const minutes = minutesOf(window);
    const percent = usedPercentOf(detail);
    if (minutes === null || percent === null) continue;
    const next = durationWindow(minutes, percent, resetOf(detail));
    if (!windows.some((existing) => existing.id === next.id)) windows.push(next);
  }
  const membership = root['membership'];
  const plan = typeof usage?.['plan'] === 'string'
    ? usage['plan']
    : typeof membership === 'string'
      ? membership
      : null;
  return { windows, plan };
}

async function collectKimi(ctx: CollectorContext): Promise<CollectedAccount[]> {
  const oauth = await readOAuth(ctx.home);
  const oauthLive = oauth?.accessToken != null && oauth.expiresAtMs !== null && oauth.expiresAtMs > ctx.now();
  const oauthExpired = oauth?.accessToken != null && !oauthLive;
  const token = oauthLive ? oauth!.accessToken! : configApiKey('kimi');
  const base: AccountBase = oauthLive || (oauthExpired && token === null)
    ? { key: 'kimi:native', label: 'Kimi Code sign-in', source: 'api' }
    : { key: 'kimi:key', label: 'Kimi API key', source: 'api' };
  if (token === null) {
    return oauthExpired ? [errorAccount(base, SIGN_IN_EXPIRED)] : [notConfigured('kimi', 'Kimi Code')];
  }
  try {
    const baseUrl = oauthLive ? await readBaseUrl(ctx.home) : KIMI_DEFAULT_BASE_URL;
    const reply = await fetchJson(ctx, `${baseUrl}/usages`, { Authorization: `Bearer ${token}` });
    if (reply.status < 200 || reply.status > 299) {
      return [httpFailure(base, reply, { providerName: 'Kimi Code', rejected: KEY_REJECTED })];
    }
    if (!recordOf(reply.body)) return [errorAccount(base, 'unreadable usage response')];
    const reading = parseKimiUsages(reply.body);
    if (!reading) return [oauthExpired ? errorAccount(base, SIGN_IN_EXPIRED) : unavailableAccount(base, 'No limits reported.')];
    return [okAccount({ ...base, plan: reading.plan }, { windows: reading.windows })];
  } catch (err) {
    return [thrownFailure(base, err)];
  }
}

export const kimiCollector: PlanUsageCollector = {
  id: 'kimi',
  collect: collectKimi,
};
