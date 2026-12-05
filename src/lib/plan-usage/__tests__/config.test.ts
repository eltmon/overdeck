import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { invalidatePlanUsageConfig, readPlanUsageConfig } from '../config.js';

// PAN-6054 WI-5: the `usage:` config block reader.

describe('readPlanUsageConfig', () => {
  let home: string;
  const originalHome = process.env['OVERDECK_HOME'];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6054-usage-config-'));
    process.env['OVERDECK_HOME'] = home;
    invalidatePlanUsageConfig();
  });

  afterEach(() => {
    invalidatePlanUsageConfig();
    process.env['OVERDECK_HOME'] = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('returns the defaults when config.yaml is missing', () => {
    expect(readPlanUsageConfig()).toEqual({ claudePolling: true, refreshMinutes: 5, modelPrices: {} });
  });

  it('falls back to 5 for a refresh_minutes outside 5/15, including the old 1-minute profile', () => {
    writeFileSync(join(home, 'config.yaml'), 'usage:\n  refresh_minutes: 7\n');
    expect(readPlanUsageConfig().refreshMinutes).toBe(5);
    invalidatePlanUsageConfig();
    writeFileSync(join(home, 'config.yaml'), 'usage:\n  refresh_minutes: 1\n');
    expect(readPlanUsageConfig().refreshMinutes).toBe(5);
  });

  it('honours claude_polling false and a valid refresh profile', () => {
    writeFileSync(join(home, 'config.yaml'), 'usage:\n  claude_polling: false\n  refresh_minutes: 15\n');
    expect(readPlanUsageConfig()).toEqual({ claudePolling: false, refreshMinutes: 15, modelPrices: {} });
  });

  it('caches until invalidated', () => {
    writeFileSync(join(home, 'config.yaml'), 'usage:\n  refresh_minutes: 5\n');
    expect(readPlanUsageConfig().refreshMinutes).toBe(5);
    writeFileSync(join(home, 'config.yaml'), 'usage:\n  refresh_minutes: 15\n');
    expect(readPlanUsageConfig().refreshMinutes).toBe(5);
    invalidatePlanUsageConfig();
    expect(readPlanUsageConfig().refreshMinutes).toBe(15);
  });

  it('reads model_prices and drops invalid rows (PAN-6056)', () => {
    writeFileSync(
      join(home, 'config.yaml'),
      [
        'usage:',
        '  model_prices:',
        '    m1: { input: 2, output: 8 }',
        '    m2: { input: -1 }',
        '    m3: { map_to: claude-opus-4-8, cache_read: 0.5 }',
        '    m4: { map_to: "" }',
        '    m5: { output: .inf }',
        '    m6: {}',
        '    m7: { output: "x" }',
        '',
      ].join('\n'),
    );
    expect(readPlanUsageConfig().modelPrices).toEqual({
      m1: { input: 2, output: 8 },
      m3: { mapTo: 'claude-opus-4-8', cacheRead: 0.5 },
    });
  });
});
