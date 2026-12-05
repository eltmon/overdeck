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

  const DEFAULT_LIMITS = {
    warnPercent: 80,
    notify: true,
    autoContinue: true,
    snoozeLimited: false,
    fallbackModel: null,
    idleCompaction: 'on_return',
  };

  it('returns the defaults when config.yaml is missing', () => {
    expect(readPlanUsageConfig()).toEqual({ claudePolling: true, refreshMinutes: 5, ...DEFAULT_LIMITS });
  });

  // PAN-6057 config.ac1
  it('returns the S4 limit defaults when there is no usage block', () => {
    writeFileSync(join(home, 'config.yaml'), 'unrelated: 1\n');
    expect(readPlanUsageConfig()).toMatchObject(DEFAULT_LIMITS);
  });

  it('reads valid S4 limit settings', () => {
    writeFileSync(
      join(home, 'config.yaml'),
      [
        'usage:',
        '  warn_percent: 90',
        '  notify: false',
        '  auto_continue: false',
        '  snooze_limited: true',
        '  fallback_model: gpt-5.5',
        '  idle_compaction: before_cache_expiry',
        '',
      ].join('\n'),
    );
    expect(readPlanUsageConfig()).toMatchObject({
      warnPercent: 90,
      notify: false,
      autoContinue: false,
      snoozeLimited: true,
      fallbackModel: 'gpt-5.5',
      idleCompaction: 'before_cache_expiry',
    });
  });

  it('reads each invalid S4 value as its default', () => {
    writeFileSync(
      join(home, 'config.yaml'),
      [
        'usage:',
        '  warn_percent: 101',
        '  notify: maybe',
        '  auto_continue: 1',
        '  snooze_limited: "yes"',
        '  fallback_model: "a b"',
        '  idle_compaction: sometimes',
        '',
      ].join('\n'),
    );
    expect(readPlanUsageConfig()).toMatchObject(DEFAULT_LIMITS);
    invalidatePlanUsageConfig();
    writeFileSync(join(home, 'config.yaml'), 'usage:\n  warn_percent: 80.5\n');
    expect(readPlanUsageConfig().warnPercent).toBe(80);
    invalidatePlanUsageConfig();
    writeFileSync(join(home, 'config.yaml'), 'usage:\n  warn_percent: 49\n');
    expect(readPlanUsageConfig().warnPercent).toBe(80);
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
    expect(readPlanUsageConfig()).toEqual({ claudePolling: false, refreshMinutes: 15, ...DEFAULT_LIMITS });
  });

  it('caches until invalidated', () => {
    writeFileSync(join(home, 'config.yaml'), 'usage:\n  refresh_minutes: 5\n');
    expect(readPlanUsageConfig().refreshMinutes).toBe(5);
    writeFileSync(join(home, 'config.yaml'), 'usage:\n  refresh_minutes: 15\n');
    expect(readPlanUsageConfig().refreshMinutes).toBe(5);
    invalidatePlanUsageConfig();
    expect(readPlanUsageConfig().refreshMinutes).toBe(15);
  });
});
