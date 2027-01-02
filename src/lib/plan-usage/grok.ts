/**
 * plan-usage/grok.ts — the Grok plan-usage collector (PAN-6055 WI-7).
 *
 * The key is the first entry with a non-empty `key` in `$GROK_HOME/auth.json`
 * (default `~/.grok/auth.json`), the same entry rule as `readGrokSignIn`. An
 * entry whose `expires_at` has passed and that has no `refresh_token` is an
 * expired sign-in, reported without a request. Request:
 * `GET https://cli-chat-proxy.grok.com/v1/billing?format=credits` with a
 * bearer key.
 *
 * `parseGrokBilling` maps `{ credits: { used, limit, period, resetsAt } }` to
 * one window by period (weekly, monthly, or the subscription's credits). The
 * hub reader (D-8) uses it for hub accounts whose provider is Grok.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PlanUsageWindow } from '@overdeck/contracts';

import {
  errorAccount,
  fetchJson,
  httpFailure,
  isoFromEpochOrIso,
  notConfigured,
  okAccount,
  percentOf,
  recordOf,
  thrownFailure,
  windowFromDuration,
  type AccountBase,
  type CollectedAccount,
  type CollectorContext,
  type PlanUsageCollector,
} from './collector.js';

export const GROK_BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';
const SIGN_IN_EXPIRED = 'Grok sign-in expired — run grok login';
const BASE: AccountBase = { key: 'grok:native', label: 'Grok sign-in', source: 'api' };

interface GrokKey {
  key: string;
  expired: boolean;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

async function readGrokKey(home: string, nowMs: number): Promise<GrokKey | null> {
  const dir = process.env['GROK_HOME'] ?? join(home, '.grok');
  let parsed: Record<string, unknown> | null;
  try {
    parsed = recordOf(JSON.parse(await readFile(join(dir, 'auth.json'), 'utf8')));
  } catch {
    return null;
  }
  // PAN-8565: a `cursor::` scope is CLI 2.x's sign-in with Cursor; its token is not Grok's billing credential.
  const entry = Object.entries(parsed ?? {})
    .filter(([scope]) => !scope.startsWith('cursor::'))
    .map(([, value]) => recordOf(value))
    .find((value) => nonEmptyString(value?.['key']));
  if (!entry) return null;
  const expiresAt = typeof entry['expires_at'] === 'string' ? Date.parse(entry['expires_at']) : Number.NaN;
  const usable = expiresAt > nowMs || nonEmptyString(entry['refresh_token']);
  return { key: entry['key'] as string, expired: !usable };
}

/** The credits window in a Grok billing body; null when the body has no usable credits. */
export function parseGrokBilling(body: unknown): { windows: PlanUsageWindow[] } | null {
  const credits = recordOf(recordOf(body)?.['credits']);
  if (!credits) return null;
  const usedPercent = percentOf(credits['used'], credits['limit']);
  if (usedPercent === null) return null;
  const resetsAt = isoFromEpochOrIso(credits['resetsAt'] ?? credits['resets_at']);
  const period = credits['period'];
  const window = period === 'weekly'
    ? windowFromDuration('weekly', 'Weekly credits', 'Wk', usedPercent, resetsAt, 10080)
    : period === 'monthly'
      ? windowFromDuration('monthly', 'Monthly credits', 'Mo', usedPercent, resetsAt, 43200)
      : windowFromDuration('pool:subscription', 'Credits', 'Credits', usedPercent, resetsAt, null);
  return { windows: [window] };
}

async function collectGrok(ctx: CollectorContext): Promise<CollectedAccount[]> {
  const grokKey = await readGrokKey(ctx.home, ctx.now());
  if (!grokKey) return [notConfigured('grok', 'Grok')];
  if (grokKey.expired) return [errorAccount(BASE, SIGN_IN_EXPIRED)];
  try {
    const reply = await fetchJson(ctx, GROK_BILLING_URL, { Authorization: `Bearer ${grokKey.key}` });
    if (reply.status < 200 || reply.status > 299) {
      return [httpFailure(BASE, reply, { providerName: 'Grok', rejected: SIGN_IN_EXPIRED })];
    }
    const reading = parseGrokBilling(reply.body);
    return [reading ? okAccount(BASE, reading) : errorAccount(BASE, 'unreadable usage response')];
  } catch (err) {
    return [thrownFailure(BASE, err)];
  }
}

export const grokCollector: PlanUsageCollector = {
  id: 'grok',
  collect: collectGrok,
};
