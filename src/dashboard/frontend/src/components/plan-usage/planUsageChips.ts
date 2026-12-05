/**
 * PAN-6054/PAN-6055: the compact widget's chip model and overflow fit, kept
 * out of PlanUsageWidget.tsx (moved there unchanged by PAN-6055 except where
 * noted).
 *
 * A chip shows its provider's headline window: the preferred window when the
 * provider marks one, else the most-used (`headline`). A pool window shows
 * its name first ("Cursor 64%"), a scoped window after ("12% Fable"). An
 * account with no windows but prepaid balances shows the balances
 * ("¥110.00 · $4.20", no %). With the viewer's chip template set (D-11),
 * an `ok` account shows the rendered template instead.
 */
import type { PlanUsageAccount, PlanUsageProvider, PlanUsageWindow } from '@overdeck/contracts';

import {
  activeAccount,
  balanceText,
  formatDuration,
  headline,
  health,
  minutesToReset,
  overageSuffix,
  shownPercent,
  USAGE_WARN_PERCENT,
  type UsageUnit,
} from './usageFormat';
import { renderUsageTemplate } from './usageTemplate';

export interface ChipModel {
  provider: PlanUsageProvider;
  account: PlanUsageAccount;
  top: PlanUsageWindow | null;
  used: number;
  near: boolean;
  exhausted: boolean;
  /** Prepaid balances, shown when there is no window. */
  balance: string;
  /** The rendered chip template; '' for the built-in chip. */
  custom: string;
  /** Visible text, for width estimates and the "+N" title. */
  text: string;
  countdown: string;
}

/** The chip's value text: "64%", "12% Fable", "Cursor 64%". */
export function chipValue(top: PlanUsageWindow, unit: UsageUnit): string {
  const percent = `${shownPercent(top.usedPercent, unit)}%`;
  if (top.kind === 'pool') return `${top.shortLabel} ${percent}`;
  return top.kind === 'scoped' ? `${percent} ${top.shortLabel}` : percent;
}

export function chipModel(provider: PlanUsageProvider, unit: UsageUnit, nowMs: number, template = ''): ChipModel | null {
  const account = activeAccount(provider);
  if (!account) return null;
  const top = headline(account);
  const used = top?.usedPercent ?? 0;
  const exhausted = top !== null && health(used, top.limitReached) === 'exhausted';
  const near = top !== null && used >= USAGE_WARN_PERCENT;
  const balance = top ? '' : balanceText(account);
  const custom = template && account.status === 'ok' ? renderUsageTemplate(template, provider, unit, nowMs) : '';
  const value = top ? chipValue(top, unit) : balance;
  const countdown = near && top && !custom ? formatDuration(minutesToReset(top.resetsAt, nowMs)) : '';
  const text = custom || value + overageSuffix(account);
  return { provider, account, top, used, near, exhausted, balance, custom, text, countdown };
}

/**
 * Chip widths for the overflow fit: the rendered width when layout has
 * measured this exact chip content, else a rough estimate (test DOMs have
 * no layout, and a hidden chip cannot be measured until it was shown once).
 */
const CHIP_BASE = 10 + 12 + 4;
const CHAR = 7;
const GAP = 4;
const MORE_TAG = 32;

/** The measurement key: provider and whether countdowns are hidden. A content change resizes the chip and re-measures it. */
export function chipKey(chip: ChipModel, tight: boolean): string {
  return `${chip.provider.id}|${tight ? 't' : 'f'}`;
}

function chipWidth(chip: ChipModel, tight: boolean, measured: Readonly<Record<string, number>>): number {
  const known = measured[chipKey(chip, tight)];
  if (known !== undefined) return known;
  const stale = chip.account.stale ? 15 : 0;
  const countdown = !tight && chip.countdown ? 4 + (chip.countdown.length + 2) * 6.6 : 0;
  return CHIP_BASE + Math.max(3, chip.text.length) * CHAR + countdown + stale;
}

function visibleCount(chips: readonly ChipModel[], hidden: Set<string>): number {
  return chips.filter((chip) => !hidden.has(chip.provider.id)).length;
}

/** O12: which chips to hide so the row fits `width`. Calm chips go first, lowest used first. */
export function fitChips(
  chips: readonly ChipModel[],
  width: number | null,
  measured: Readonly<Record<string, number>> = {},
): { tight: boolean; hidden: Set<string> } {
  const hidden = new Set<string>();
  if (width === null || width <= 0) return { tight: false, hidden };
  const total = (tight: boolean, extra = 0) =>
    chips.filter((chip) => !hidden.has(chip.provider.id)).reduce((sum, chip) => sum + chipWidth(chip, tight, measured) + GAP, 0) + extra;
  if (total(false) <= width) return { tight: false, hidden };
  if (total(true) <= width) return { tight: true, hidden };
  const order = [...chips].sort((a, b) => Number(a.near) - Number(b.near) || a.used - b.used);
  for (const chip of order) {
    if (visibleCount(chips, hidden) <= 1) break;
    hidden.add(chip.provider.id);
    if (total(true, MORE_TAG) <= width) break;
  }
  return { tight: true, hidden };
}
