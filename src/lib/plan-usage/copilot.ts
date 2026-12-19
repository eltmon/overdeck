/**
 * plan-usage/copilot.ts — the GitHub Copilot plan-usage collector (PAN-6055 WI-10).
 *
 * Runs `gh api /copilot_internal/user` with the operator's own gh login: the
 * environment drops `GH_TOKEN`, `GITHUB_TOKEN` and `GH_ENTERPRISE_TOKEN`, so
 * a token the dashboard inherited is never used. No gh on PATH → not set up.
 * Copilot's default usage access is `ask`, so the service runs this only
 * after the operator allows it (D-4).
 *
 * Mapping (the planning probe's recorded body): plan from `access_type_sku`
 * (contains `free` → "Free") else `copilot_plan`; each quota snapshot
 * (premium requests, chat, completions) that is limited and has a quota is a
 * pool window at `100 − percent_remaining`, resetting at
 * `quota_reset_date_utc`. Premium requests are the preferred window when
 * present, else Chat.
 */

import type { PlanUsageWindow } from '@overdeck/contracts';
import { runGh } from '../github-quota/run-gh.js';

import {
  errorAccount,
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

const BASE: AccountBase = { key: 'copilot:native', label: 'GitHub sign-in', source: 'cli' };
const INHERITED_TOKENS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN'];

const SNAPSHOTS = [
  { name: 'premium_interactions', id: 'pool:aic', label: 'Premium requests', shortLabel: 'AIC' },
  { name: 'chat', id: 'pool:chat', label: 'Chat', shortLabel: 'Chat' },
  { name: 'completions', id: 'pool:completions', label: 'Completions', shortLabel: 'Compl' },
] as const;

const PLANS: Record<string, string> = { individual: 'Pro', business: 'Business', enterprise: 'Enterprise' };

function titleCase(value: string): string {
  return value.replace(/[_-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function planOf(body: Record<string, unknown>): string | null {
  const sku = body['access_type_sku'];
  if (typeof sku === 'string' && sku.toLowerCase().includes('free')) return 'Free';
  const plan = body['copilot_plan'];
  if (typeof plan !== 'string' || plan === '') return null;
  return PLANS[plan] ?? titleCase(plan);
}

function resetOf(body: Record<string, unknown>): string | null {
  const utc = body['quota_reset_date_utc'];
  if (typeof utc === 'string' && !Number.isNaN(Date.parse(utc))) return new Date(utc).toISOString();
  const date = body['quota_reset_date'];
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) return `${date}T00:00:00.000Z`;
  return null;
}

/** Plan and windows from a `/copilot_internal/user` body; null when the body is not an object. */
export function parseCopilotUser(body: unknown): { plan: string | null; windows: PlanUsageWindow[] } | null {
  const root = recordOf(body);
  if (!root) return null;
  const snapshots = recordOf(root['quota_snapshots']) ?? {};
  const resetsAt = resetOf(root);
  const windows: PlanUsageWindow[] = [];
  for (const spec of SNAPSHOTS) {
    const snapshot = recordOf(snapshots[spec.name]);
    if (!snapshot) continue;
    const entitlement = numberOf(snapshot['entitlement']);
    const remaining = numberOf(snapshot['percent_remaining']);
    if (snapshot['unlimited'] === true || entitlement === null || entitlement <= 0 || snapshot['has_quota'] === false) continue;
    if (remaining === null) continue;
    windows.push(windowFromDuration(spec.id, spec.label, spec.shortLabel, 100 - remaining, resetsAt, null));
  }
  const preferred = windows.find((window) => window.id === 'pool:aic') ?? windows.find((window) => window.id === 'pool:chat');
  return {
    plan: planOf(root),
    windows: windows.map((window) => (window === preferred ? { ...window, preferred: true } : window)),
  };
}

async function collectCopilot(ctx: CollectorContext): Promise<CollectedAccount[]> {
  const gh = await ctx.resolveBinary('gh');
  if (gh === null) return [notConfigured('copilot', 'Copilot')];
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of INHERITED_TOKENS) delete env[name];
  // PAN-6698: through the metered door. The injected exec still runs the
  // resolved binary with the cleaned environment; a non-zero exit is thrown so
  // the door can see a refusal in stderr, and is read from `ran` below.
  const ran: { result?: { code: number; stdout: string; stderr: string } } = {};
  try {
    await runGh(['api', '/copilot_internal/user'], {
      caller: 'plan-usage',
      exec: async (args) => {
        const result = await ctx.execFile(gh, args, env);
        ran.result = result;
        if (result.code !== 0) throw Object.assign(new Error('gh api failed'), result);
        return result;
      },
    });
  } catch {
    // The exec itself failed (no result), or gh exited non-zero (handled below).
  }
  const result = ran.result;
  if (!result) return [errorAccount(BASE, 'gh api failed')];
  if (result.code !== 0) {
    if (result.stderr.includes('HTTP 404')) return [unavailableAccount(BASE, 'No Copilot subscription on this GitHub login')];
    if (result.stderr.includes('HTTP 401') || result.stderr.includes('gh auth login')) {
      return [errorAccount(BASE, 'GitHub sign-in expired — run gh auth login')];
    }
    return [errorAccount(BASE, 'gh api failed')];
  }
  let body: unknown;
  try {
    body = JSON.parse(result.stdout);
  } catch {
    return [errorAccount(BASE, 'unreadable usage response')];
  }
  const reading = parseCopilotUser(body);
  if (!reading) return [errorAccount(BASE, 'unreadable usage response')];
  return [okAccount({ ...BASE, plan: reading.plan }, { windows: reading.windows })];
}

export const copilotCollector: PlanUsageCollector = {
  id: 'copilot',
  collect: collectCopilot,
};
