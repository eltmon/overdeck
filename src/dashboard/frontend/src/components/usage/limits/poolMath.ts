/**
 * Pooled Limits bars (PAN-6056 WI-17): one bar per window spanning every
 * account of a provider, one segment per account, weighted by plan capacity
 * (`capacityWeight` in @overdeck/contracts).
 *
 * Codex accounts pool by window kind (session, weekly). Claude accounts pool by
 * window id, so model-scoped windows (`scoped:<model>`) stay separate bars.
 * Pool used % is the weighted mean of the segments. An account whose weekly
 * window is spent (≥ 99.5 %) shows its session segment at 100 %: it cannot
 * serve until the weekly reset. The refill is what the soonest reset gives
 * back, as a share of the whole pool. Pure; percentages are in "used" terms.
 */
import { capacityEntry, capacityWeight, type PlanUsageAccount, type PlanUsageWindow } from '@overdeck/contracts';

import { elapsedPercent } from '../../plan-usage/usageFormat';

const WEEKLY_EXHAUSTED_PERCENT = 99.5;

export interface PoolSegment {
  accountKey: string;
  label: string;
  plan: string | null;
  weight: number;
  /** True when the weight comes from an inferred capacity entry or no entry at all. */
  weightInferred: boolean;
  /** Width share of the bar: weight ÷ total weight. */
  share: number;
  usedPercent: number;
  resetsAt: string | null;
  /** Even-pace mark in used terms (elapsed % of the window); null without reset data. */
  paceTick: number | null;
  refillsSoonest: boolean;
  window: PlanUsageWindow;
  account: PlanUsageAccount;
}

export interface PoolWindow {
  /** The grouping key: a window kind (Codex) or a window id (Claude). */
  key: string;
  kind: PlanUsageWindow['kind'];
  label: string;
  usedPercent: number;
  segments: PoolSegment[];
  /** Pool share the soonest reset gives back. */
  refillPercent: number;
  refillAt: string | null;
  refillInMinutes: number | null;
}

/** How a provider's windows pool: Codex by kind, everything else by window id. */
export function poolKeyOf(provider: string, window: PlanUsageWindow): string {
  return provider === 'codex' ? window.kind : window.id;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

function segmentUsed(account: PlanUsageAccount, window: PlanUsageWindow): number {
  if (window.kind !== 'session') return window.usedPercent;
  const weekly = account.windows.find((candidate) => candidate.kind === 'weekly');
  return weekly && weekly.usedPercent >= WEEKLY_EXHAUSTED_PERCENT ? 100 : window.usedPercent;
}

/** The pool of every account's window that groups under `key`; null when no account has one. */
export function poolWindow(provider: string, accounts: readonly PlanUsageAccount[], key: string, nowMs: number): PoolWindow | null {
  const members = accounts.flatMap((account) => {
    const window = account.windows.find((candidate) => poolKeyOf(provider, candidate) === key);
    return window ? [{ account, window }] : [];
  });
  if (members.length === 0) return null;

  const weighted = members.map(({ account, window }) => {
    const entry = capacityEntry(provider, account.plan);
    return {
      account,
      window,
      weight: capacityWeight(provider, account.plan, window.kind),
      weightInferred: !entry || entry.source === 'inferred',
      usedPercent: segmentUsed(account, window),
    };
  });
  const totalWeight = weighted.reduce((sum, member) => sum + member.weight, 0);
  const soonestMs = weighted.reduce<number | null>((soonest, member) => {
    const at = member.window.resetsAt ? Date.parse(member.window.resetsAt) : NaN;
    return Number.isFinite(at) && (soonest === null || at < soonest) ? at : soonest;
  }, null);
  const refillsSoonest = (window: PlanUsageWindow) =>
    soonestMs !== null && window.resetsAt !== null && Date.parse(window.resetsAt) === soonestMs;

  const segments: PoolSegment[] = weighted.map((member) => ({
    accountKey: member.account.key,
    label: member.account.label,
    plan: member.account.plan,
    weight: member.weight,
    weightInferred: member.weightInferred,
    share: member.weight / totalWeight,
    usedPercent: member.usedPercent,
    resetsAt: member.window.resetsAt,
    paceTick: elapsedPercent(member.window, nowMs),
    refillsSoonest: refillsSoonest(member.window),
    window: member.window,
    account: member.account,
  }));
  const first = members[0]!.window;
  return {
    key,
    kind: first.kind,
    label: first.label,
    usedPercent: round1(segments.reduce((sum, segment) => sum + segment.weight * segment.usedPercent, 0) / totalWeight),
    segments,
    refillPercent: round1(segments
      .filter((segment) => segment.refillsSoonest)
      .reduce((sum, segment) => sum + segment.weight * segment.usedPercent, 0) / totalWeight),
    refillAt: soonestMs === null ? null : new Date(soonestMs).toISOString(),
    refillInMinutes: soonestMs === null ? null : Math.max(0, Math.round((soonestMs - nowMs) / 60_000)),
  };
}

/** Every pool of a provider, in the order its accounts first report the windows. */
export function poolWindows(provider: string, accounts: readonly PlanUsageAccount[], nowMs: number): PoolWindow[] {
  const keys: string[] = [];
  for (const account of accounts) {
    for (const window of account.windows) {
      const key = poolKeyOf(provider, window);
      if (!keys.includes(key)) keys.push(key);
    }
  }
  return keys.flatMap((key) => {
    const pool = poolWindow(provider, accounts, key, nowMs);
    return pool ? [pool] : [];
  });
}
