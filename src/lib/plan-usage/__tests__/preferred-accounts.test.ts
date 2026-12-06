import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';

import { invalidatePlanUsageConfig, readPlanUsageConfig } from '../config.js';
import { savePreferredAccount } from '../preferred-accounts.js';

// PAN-6058 WI-7: the pinned account is saved in config.yaml without touching other keys.

describe('savePreferredAccount', () => {
  let home: string;
  const originalHome = process.env['OVERDECK_HOME'];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6058-preferred-'));
    process.env['OVERDECK_HOME'] = home;
    invalidatePlanUsageConfig();
  });

  afterEach(() => {
    invalidatePlanUsageConfig();
    process.env['OVERDECK_HOME'] = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('keeps the other usage and models keys, and null clears the pin', async () => {
    writeFileSync(join(home, 'config.yaml'), '# my config\nusage:\n  claude_polling: false\nmodels:\n  default: claude-sonnet\n');
    await savePreferredAccount('codex', 'codex:pool:work.json');

    const saved = yaml.load(readFileSync(join(home, 'config.yaml'), 'utf8')) as Record<string, Record<string, unknown>>;
    expect(saved['usage']).toMatchObject({ claude_polling: false, preferred_accounts: { codex: 'codex:pool:work.json' } });
    expect(saved['models']).toEqual({ default: 'claude-sonnet' });
    expect(readFileSync(join(home, 'config.yaml'), 'utf8')).toContain('# my config');
    expect(readPlanUsageConfig().preferredAccounts).toEqual({ claude: null, codex: 'codex:pool:work.json' });
    expect(readPlanUsageConfig().claudePolling).toBe(false);

    await savePreferredAccount('codex', null);
    expect(readPlanUsageConfig().preferredAccounts.codex).toBeNull();
    expect(readPlanUsageConfig().claudePolling).toBe(false);
  });

  it('writes config.yaml atomically with mode 0600 and leaves no partial file (security review)', async () => {
    writeFileSync(join(home, 'config.yaml'), 'api_keys:\n  openai: sk-test\n', { mode: 0o644 });
    await savePreferredAccount('codex', 'codex:native');
    expect(statSync(join(home, 'config.yaml')).mode & 0o777).toBe(0o600);
    expect(readdirSync(home).filter((name) => name.endsWith('.partial'))).toEqual([]);
    expect(readFileSync(join(home, 'config.yaml'), 'utf8')).toContain('sk-test');
  });

  it('creates config.yaml when it is missing', async () => {
    await savePreferredAccount('claude', 'claude:pool:alt.json');
    expect(readPlanUsageConfig().preferredAccounts.claude).toBe('claude:pool:alt.json');
  });
});
