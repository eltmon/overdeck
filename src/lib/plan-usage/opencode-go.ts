/**
 * plan-usage/opencode-go.ts — the OpenCode Go plan-usage collector (PAN-6055 WI-9).
 *
 * Key order (D-2): the usage credential store `opencode-go`, then
 * `~/.local/share/opencode/auth.json` entry `opencode-go`, then entry
 * `opencode` (each `{ type: 'api', key }`, the key OpenCode saved with
 * `/connect`). Request: `GET https://opencode.ai/zen/go/v1/usage` with a
 * bearer key. A 403 `EntitlementError` means the key has no Go subscription.
 *
 * Mapping: `session`, `weekly` and `monthly` objects (top level or under
 * `usage`) with `usedPercent | used_percent | percent` (or `used`/`limit`)
 * and `resetsAt | resets_at | reset_at` become those windows; a `balance`
 * number becomes the "Zen balance" credits.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PlanUsageCredits, PlanUsageWindow } from '@overdeck/contracts';

import {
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

export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';
const BASE: AccountBase = { key: 'opencode-go:key', label: 'OpenCode Go key', source: 'api' };

const WINDOWS = [
  { name: 'session', label: '5-hour', shortLabel: '5h', minutes: 300 },
  { name: 'weekly', label: 'Weekly', shortLabel: 'Wk', minutes: 10080 },
  { name: 'monthly', label: 'Monthly', shortLabel: 'Mo', minutes: 43200 },
] as const;

/** The key OpenCode saved with /connect: entry `opencode-go`, else `opencode`. */
async function readOpencodeAuthKey(home: string): Promise<string | null> {
  try {
    const auth = recordOf(JSON.parse(await readFile(join(home, '.local', 'share', 'opencode', 'auth.json'), 'utf8')));
    for (const name of ['opencode-go', 'opencode']) {
      const entry = recordOf(auth?.[name]);
      const key = entry?.['key'];
      if (entry?.['type'] === 'api' && typeof key === 'string' && key.trim() !== '') return key.trim();
    }
  } catch {
    // No OpenCode sign-in on this machine.
  }
  return null;
}

function windowOf(entry: Record<string, unknown>, spec: (typeof WINDOWS)[number]): PlanUsageWindow | null {
  const percent = numberOf(entry['usedPercent'] ?? entry['used_percent'] ?? entry['percent']) ?? percentOf(entry['used'], entry['limit']);
  if (percent === null) return null;
  const resetsAt = isoFromEpochOrIso(entry['resetsAt'] ?? entry['resets_at'] ?? entry['reset_at']);
  return windowFromDuration(spec.name, spec.label, spec.shortLabel, percent, resetsAt, spec.minutes);
}

/** The windows and Zen balance in a usage body; null when it holds neither. */
export function parseOpencodeGoUsage(body: unknown): { windows: PlanUsageWindow[]; credits: PlanUsageCredits | null } | null {
  const root = recordOf(body);
  if (!root) return null;
  const scope = recordOf(root['usage']) ?? root;
  const windows: PlanUsageWindow[] = [];
  for (const spec of WINDOWS) {
    const entry = recordOf(scope[spec.name]) ?? recordOf(root[spec.name]);
    const window = entry ? windowOf(entry, spec) : null;
    if (window) windows.push(window);
  }
  const balance = numberOf(root['balance'] ?? scope['balance']);
  const credits: PlanUsageCredits | null = balance === null
    ? null
    : { title: 'Zen balance', enabled: true, currency: 'USD', balance, used: null, limit: null, unlimited: false, percent: null };
  if (windows.length === 0 && credits === null) return null;
  return { windows, credits };
}

function isEntitlementError(body: unknown): boolean {
  return recordOf(recordOf(body)?.['error'])?.['type'] === 'EntitlementError';
}

async function collectOpencodeGo(ctx: CollectorContext): Promise<CollectedAccount[]> {
  const key = (await ctx.readCredential('opencode-go')) ?? (await readOpencodeAuthKey(ctx.home));
  if (key === null) return [notConfigured('opencode-go', 'OpenCode Go')];
  try {
    const reply = await fetchJson(ctx, OPENCODE_GO_USAGE_URL, { Authorization: `Bearer ${key}` });
    if (reply.status === 403 && isEntitlementError(reply.body)) {
      return [unavailableAccount(BASE, 'No OpenCode Go subscription on this key')];
    }
    if (reply.status < 200 || reply.status > 299) {
      return [httpFailure(BASE, reply, { providerName: 'OpenCode Go', rejected: 'OpenCode Go key rejected' })];
    }
    const reading = parseOpencodeGoUsage(reply.body);
    return [reading ? okAccount(BASE, reading) : errorAccount(BASE, 'unreadable usage response')];
  } catch (err) {
    return [thrownFailure(BASE, err)];
  }
}

export const opencodeGoCollector: PlanUsageCollector = {
  id: 'opencode-go',
  collect: collectOpencodeGo,
};
