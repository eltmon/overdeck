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
    expect(readPlanUsageConfig()).toEqual({ claudePolling: true, refreshMinutes: 5, preferredAccounts: { claude: null, codex: null } });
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
    expect(readPlanUsageConfig()).toMatchObject({ claudePolling: false, refreshMinutes: 15 });
  });

  it('keeps well-formed preferred_accounts for their own provider only (PAN-6058)', () => {
    writeFileSync(join(home, 'config.yaml'), [
      'usage:',
      '  preferred_accounts:',
      '    claude: claude:native',
      '    codex: codex:pool:work.json',
    ].join('\n'));
    expect(readPlanUsageConfig().preferredAccounts).toEqual({ claude: 'claude:native', codex: 'codex:pool:work.json' });
  });

  it.each([
    ['a key of the other provider', 'codex:pool:work.json', 'claude:native'],
    ['a malformed key', 'codex:pool:', 'codex'],
    ['a key with whitespace', 'claude:pool:my file.json', 'codex:pool:a b.json'],
    ['a number', '42', '7'],
  ])('maps %s to null', (_label, claude, codex) => {
    writeFileSync(join(home, 'config.yaml'), `usage:\n  preferred_accounts:\n    claude: "${claude}"\n    codex: "${codex}"\n`);
    expect(readPlanUsageConfig().preferredAccounts).toEqual({ claude: null, codex: null });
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
