/**
 * plan-usage/muse.ts — the Muse plan-usage collector (PAN-6055 WI-13).
 *
 * Runs `muse usage --json` (Muse's "show your subscription allowance" command,
 * which makes no model turn). No muse on PATH → not set up. A null
 * `allowance` means no limits: `reason: 'no_allowance'` is an account with no
 * subscription limits. An `allowance` object (checkpoint CP-7) gives the plan
 * from `tier` and the `session` and `weekly` windows from
 * `usedPercent | used_percent` and `resetsAt | resets_at`.
 */

import type { PlanUsageWindow } from '@overdeck/contracts';

import {
  errorAccount,
  isoFromEpochOrIso,
  notConfigured,
  numberOf,
  okAccount,
  recordOf,
  unavailableAccount,
  windowFromDuration,
  type AccountBase,
  type CollectedAccount,
  type CollectorContext,
  type PlanUsageCollector,
} from './collector.js';

const BASE: AccountBase = { key: 'muse:native', label: 'Muse sign-in', source: 'cli' };

const WINDOWS = [
  { name: 'session', label: '5-hour', shortLabel: '5h', minutes: 300 },
  { name: 'weekly', label: 'Weekly', shortLabel: 'Wk', minutes: 10080 },
] as const;

export type MuseUsageReading =
  | { kind: 'allowance'; plan: string | null; windows: PlanUsageWindow[] }
  | { kind: 'none'; message: string };

/** The allowance in a `muse usage --json` body; null when the body is not an object. */
export function parseMuseUsage(body: unknown): MuseUsageReading | null {
  const root = recordOf(body);
  if (!root) return null;
  const allowance = recordOf(root['allowance']);
  if (!allowance) {
    return {
      kind: 'none',
      message: root['reason'] === 'no_allowance' ? 'This account has no subscription limits.' : 'No limits reported.',
    };
  }
  const windows: PlanUsageWindow[] = [];
  for (const spec of WINDOWS) {
    const entry = recordOf(allowance[spec.name]);
    const percent = numberOf(entry?.['usedPercent'] ?? entry?.['used_percent']);
    if (!entry || percent === null) continue;
    const resetsAt = isoFromEpochOrIso(entry['resetsAt'] ?? entry['resets_at']);
    windows.push(windowFromDuration(spec.name, spec.label, spec.shortLabel, percent, resetsAt, spec.minutes));
  }
  const tier = allowance['tier'];
  return { kind: 'allowance', plan: typeof tier === 'string' && tier !== '' ? tier : null, windows };
}

async function collectMuse(ctx: CollectorContext): Promise<CollectedAccount[]> {
  const muse = await ctx.resolveBinary('muse');
  if (muse === null) return [notConfigured('muse', 'Muse')];
  let result: { code: number; stdout: string; stderr: string };
  try {
    result = await ctx.execFile(muse, ['usage', '--json']);
  } catch {
    return [errorAccount(BASE, 'muse usage failed')];
  }
  if (result.code !== 0) return [errorAccount(BASE, 'muse usage failed')];
  let body: unknown;
  try {
    body = JSON.parse(result.stdout);
  } catch {
    return [errorAccount(BASE, 'unreadable usage response')];
  }
  const reading = parseMuseUsage(body);
  if (!reading) return [errorAccount(BASE, 'unreadable usage response')];
  if (reading.kind === 'none') return [unavailableAccount(BASE, reading.message)];
  return [okAccount({ ...BASE, plan: reading.plan }, { windows: reading.windows })];
}

export const museCollector: PlanUsageCollector = {
  id: 'muse',
  collect: collectMuse,
};
