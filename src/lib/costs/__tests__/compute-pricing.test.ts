import { describe, expect, it } from 'vitest';

import { FLY_PRICE_TABLE, priceFlyGuest, resolveFlyPricing } from '../compute-pricing.js';

const STOPPED_PER_SECOND = (8 * 0.15) / 2_592_000;

describe('priceFlyGuest', () => {
  it('prices a guest that matches a preset row exactly', () => {
    const price = priceFlyGuest({ cpuKind: 'shared', cpus: 2, memoryMb: 2048 }, 'iad', FLY_PRICE_TABLE);

    expect(price).toMatchObject({ ok: true, basis: 'preset', regionPriced: true });
    if (!price.ok) throw new Error('expected a price');
    expect(price.monthlyRunningUsd).toBeCloseTo(13.39, 10);
    expect(price.runningUsdPerSecond).toBeCloseTo(13.39 / 2_592_000, 15);
    expect(price.stoppedUsdPerSecond).toBeCloseTo(STOPPED_PER_SECOND, 15);
  });

  it('adds extra RAM above the largest preset at or below the guest memory', () => {
    const price = priceFlyGuest({ cpuKind: 'shared', cpus: 1, memoryMb: 2048 }, 'iad', FLY_PRICE_TABLE);

    expect(price).toMatchObject({ ok: true, basis: 'preset+ram' });
    if (!price.ok) throw new Error('expected a price');
    expect(price.monthlyRunningUsd).toBeCloseTo(6.7 + 6.0, 10);
  });

  it('leaves a guest with no matching row unpriced but still prices stopped time', () => {
    const price = priceFlyGuest({ cpuKind: 'shared', cpus: 4, memoryMb: 1024 }, 'iad', FLY_PRICE_TABLE);

    expect(price.ok).toBe(false);
    if (price.ok) throw new Error('expected no price');
    expect(price.reason).toContain('shared-cpu-4x');
    expect(price.stoppedUsdPerSecond).toBeCloseTo(STOPPED_PER_SECOND, 15);
  });

  it('leaves an unknown guest unpriced', () => {
    const price = priceFlyGuest(null, 'iad', FLY_PRICE_TABLE);

    expect(price).toMatchObject({ ok: false, reason: 'guest unknown' });
    expect(price.stoppedUsdPerSecond).toBeCloseTo(STOPPED_PER_SECOND, 15);
  });

  it('uses the iad rate for a region with no multiplier, and the multiplier when configured', () => {
    const guest = { cpuKind: 'shared', cpus: 2, memoryMb: 2048 };
    const plain = priceFlyGuest(guest, 'fra', FLY_PRICE_TABLE);
    expect(plain).toMatchObject({ ok: true, regionPriced: false });
    if (!plain.ok) throw new Error('expected a price');
    expect(plain.monthlyRunningUsd).toBeCloseTo(13.39, 10);

    const { table } = resolveFlyPricing({ region_multipliers: { fra: 1.154 } });
    const scaled = priceFlyGuest(guest, 'fra', table);
    expect(scaled).toMatchObject({ ok: true, regionPriced: true });
    if (!scaled.ok) throw new Error('expected a price');
    expect(scaled.monthlyRunningUsd).toBeCloseTo(13.39 * 1.154, 10);
  });
});

describe('resolveFlyPricing', () => {
  it('returns the shipped table unchanged with no override', () => {
    expect(resolveFlyPricing(undefined)).toEqual({ table: FLY_PRICE_TABLE, overridden: false, warnings: [] });
  });

  it('adds valid override rows, warns on invalid ones, and never mutates the shipped table', () => {
    const resolved = resolveFlyPricing({
      presets: [
        { cpu_kind: 'shared', cpus: 4, memory_mb: 1024, monthly_usd: 9 },
        { cpu_kind: 'shared', cpus: 8, memory_mb: 1024, monthly_usd: -1 },
      ],
    });

    expect(resolved.overridden).toBe(true);
    expect(resolved.warnings).toEqual(['remote.fly.pricing.presets[1] ignored: monthly_usd must be a positive number']);
    const price = priceFlyGuest({ cpuKind: 'shared', cpus: 4, memoryMb: 1024 }, 'iad', resolved.table);
    expect(price).toMatchObject({ ok: true, monthlyRunningUsd: 9, basis: 'preset' });
    expect(FLY_PRICE_TABLE.presets).toHaveLength(6);
  });

  it('replaces a shipped row with the same kind, cpus and memory', () => {
    const { table } = resolveFlyPricing({ presets: [{ cpu_kind: 'shared', cpus: 2, memory_mb: 2048, monthly_usd: 20 }] });

    expect(table.presets).toHaveLength(6);
    expect(priceFlyGuest({ cpuKind: 'shared', cpus: 2, memoryMb: 2048 }, 'iad', table)).toMatchObject({
      ok: true,
      monthlyRunningUsd: 20,
    });
    expect(FLY_PRICE_TABLE.presets[3]!.monthlyUsd).toBe(13.39);
  });

  it('skips invalid scalar and region overrides with warnings', () => {
    const resolved = resolveFlyPricing({ rootfs_gb: 0, rootfs_gb_month_usd: 0.2, region_multipliers: { sin: -2 } });

    expect(resolved.table.rootfsGb).toBe(8);
    expect(resolved.table.rootfsGbMonthUsd).toBe(0.2);
    expect(resolved.table.regionMultipliers).toEqual({});
    expect(resolved.warnings).toEqual([
      'remote.fly.pricing.rootfs_gb ignored: must be a positive number',
      'remote.fly.pricing.region_multipliers.sin ignored: must be a positive number',
    ]);
    expect(FLY_PRICE_TABLE.rootfsGbMonthUsd).toBe(0.15);
  });
});
