/**
 * Fly machine price table and guest pricing (PAN-5841).
 *
 * FLY_PRICE_TABLE holds only the preset rows read from Fly's pricing page on `checkedOn`; operators add or replace
 * rows through `[remote.fly.pricing]` in config.toml. A guest with no matching row is unpriced: its running time is
 * never priced at a guessed rate. Stopped time needs no guest and is always priced.
 *
 * Monthly prices convert to per-second rates with `secondsPerMonth` (30 days), an estimate assumption: Fly bills per
 * second and does not say which month length its monthly figures use.
 */

import type { RemoteFlyPricingConfig } from '../config.js';
import type { ComputeGuest } from './compute-events.js';

export interface FlyPresetPrice {
  cpuKind: 'shared' | 'performance';
  cpus: number;
  memoryMb: number;
  monthlyUsd: number;
}

export interface FlyPriceTable {
  checkedOn: string;
  source: string;
  baseRegion: string;
  secondsPerMonth: number;
  presets: FlyPresetPrice[];
  additionalRamGbMonthUsd: number;
  rootfsGbMonthUsd: number;
  /** Assumed rootfs size of a stopped machine; no API field reports it. */
  rootfsGb: number;
  regionMultipliers: Record<string, number>;
}

export const FLY_PRICE_TABLE: FlyPriceTable = {
  checkedOn: '2026-12-03',
  source: 'https://fly.io/docs/about/pricing/',
  baseRegion: 'iad',
  secondsPerMonth: 30 * 86_400,
  presets: [
    { cpuKind: 'shared', cpus: 1, memoryMb: 256, monthlyUsd: 2.19 },
    { cpuKind: 'shared', cpus: 1, memoryMb: 512, monthlyUsd: 3.69 },
    { cpuKind: 'shared', cpus: 1, memoryMb: 1024, monthlyUsd: 6.70 },
    { cpuKind: 'shared', cpus: 2, memoryMb: 2048, monthlyUsd: 13.39 },
    { cpuKind: 'performance', cpus: 1, memoryMb: 2048, monthlyUsd: 33.00 },
    { cpuKind: 'performance', cpus: 2, memoryMb: 4096, monthlyUsd: 66.00 },
  ],
  additionalRamGbMonthUsd: 6.00,
  rootfsGbMonthUsd: 0.15,
  rootfsGb: 8,
  regionMultipliers: {},
};

export interface ResolvedFlyPricing {
  table: FlyPriceTable;
  overridden: boolean;
  warnings: string[];
}

export type GuestPrice =
  | {
      ok: true;
      monthlyRunningUsd: number;
      runningUsdPerSecond: number;
      stoppedUsdPerSecond: number;
      basis: 'preset' | 'preset+ram';
      regionPriced: boolean;
    }
  | { ok: false; reason: string; stoppedUsdPerSecond: number };

const PREFIX = 'remote.fly.pricing';

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function presetProblem(entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return 'not a table';
  const e = entry as Record<string, unknown>;
  if (e.cpu_kind !== 'shared' && e.cpu_kind !== 'performance') return "cpu_kind must be 'shared' or 'performance'";
  if (!isPositiveInteger(e.cpus)) return 'cpus must be a positive integer';
  if (!isPositiveInteger(e.memory_mb)) return 'memory_mb must be a positive integer';
  if (!isPositiveFinite(e.monthly_usd)) return 'monthly_usd must be a positive number';
  return null;
}

/** Apply config overrides to a copy of FLY_PRICE_TABLE. Invalid entries are skipped with a warning, never thrown. */
export function resolveFlyPricing(override: RemoteFlyPricingConfig | undefined): ResolvedFlyPricing {
  if (!override) return { table: FLY_PRICE_TABLE, overridden: false, warnings: [] };

  const table: FlyPriceTable = {
    ...FLY_PRICE_TABLE,
    presets: FLY_PRICE_TABLE.presets.map((row) => ({ ...row })),
    regionMultipliers: { ...FLY_PRICE_TABLE.regionMultipliers },
  };
  const warnings: string[] = [];
  let overridden = false;

  if (override.presets !== undefined) {
    if (!Array.isArray(override.presets)) {
      warnings.push(`${PREFIX}.presets ignored: must be an array of tables`);
    } else {
      override.presets.forEach((entry, i) => {
        const problem = presetProblem(entry);
        if (problem) {
          warnings.push(`${PREFIX}.presets[${i}] ignored: ${problem}`);
          return;
        }
        const row: FlyPresetPrice = {
          cpuKind: entry.cpu_kind as FlyPresetPrice['cpuKind'],
          cpus: entry.cpus as number,
          memoryMb: entry.memory_mb as number,
          monthlyUsd: entry.monthly_usd as number,
        };
        const existing = table.presets.findIndex(
          (p) => p.cpuKind === row.cpuKind && p.cpus === row.cpus && p.memoryMb === row.memoryMb,
        );
        if (existing >= 0) table.presets[existing] = row;
        else table.presets.push(row);
        overridden = true;
      });
    }
  }

  const scalars = [
    ['additional_ram_gb_month_usd', 'additionalRamGbMonthUsd'],
    ['rootfs_gb_month_usd', 'rootfsGbMonthUsd'],
    ['rootfs_gb', 'rootfsGb'],
  ] as const;
  for (const [key, field] of scalars) {
    const value: unknown = override[key];
    if (value === undefined) continue;
    if (!isPositiveFinite(value)) {
      warnings.push(`${PREFIX}.${key} ignored: must be a positive number`);
      continue;
    }
    table[field] = value;
    overridden = true;
  }

  const multipliers: unknown = override.region_multipliers;
  if (multipliers !== undefined) {
    if (multipliers === null || typeof multipliers !== 'object' || Array.isArray(multipliers)) {
      warnings.push(`${PREFIX}.region_multipliers ignored: must be a table`);
    } else {
      for (const [region, value] of Object.entries(multipliers as Record<string, unknown>)) {
        if (!isPositiveFinite(value)) {
          warnings.push(`${PREFIX}.region_multipliers.${region} ignored: must be a positive number`);
          continue;
        }
        table.regionMultipliers[region] = value;
        overridden = true;
      }
    }
  }

  return { table, overridden, warnings };
}

/** Price a machine's guest from the table: the largest same-kind, same-cpus preset at or below its memory, plus extra RAM. */
export function priceFlyGuest(guest: ComputeGuest | null, region: string | null, table: FlyPriceTable): GuestPrice {
  const stoppedUsdPerSecond = (table.rootfsGb * table.rootfsGbMonthUsd) / table.secondsPerMonth;
  if (guest === null) return { ok: false, reason: 'guest unknown', stoppedUsdPerSecond };

  let row: FlyPresetPrice | null = null;
  for (const candidate of table.presets) {
    if (candidate.cpuKind !== guest.cpuKind || candidate.cpus !== guest.cpus) continue;
    if (candidate.memoryMb > guest.memoryMb) continue;
    if (!row || candidate.memoryMb > row.memoryMb) row = candidate;
  }
  if (!row) {
    return {
      ok: false,
      reason: `no price row for ${guest.cpuKind}-cpu-${guest.cpus}x with ${guest.memoryMb} MB`,
      stoppedUsdPerSecond,
    };
  }

  const regionKnown = region !== null && Object.hasOwn(table.regionMultipliers, region);
  const multiplier = regionKnown ? table.regionMultipliers[region]! : 1;
  const base = row.monthlyUsd + ((guest.memoryMb - row.memoryMb) / 1024) * table.additionalRamGbMonthUsd;
  const monthlyRunningUsd = base * multiplier;
  return {
    ok: true,
    monthlyRunningUsd,
    runningUsdPerSecond: monthlyRunningUsd / table.secondsPerMonth,
    stoppedUsdPerSecond,
    basis: guest.memoryMb === row.memoryMb ? 'preset' : 'preset+ram',
    regionPriced: region === table.baseRegion || regionKnown,
  };
}
