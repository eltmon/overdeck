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
    expect(readPlanUsageConfig()).toEqual({
      claudePolling: true, refreshMinutes: 5, zaiSite: 'z.ai', access: {}, sources: [], preferredAccounts: { claude: null, codex: null },
    });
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

  // PAN-6055 WI-5: access, sources and zai_site.
  it('reads zai_site, falling back to z.ai for anything else', () => {
    writeFileSync(join(home, 'config.yaml'), 'usage:\n  zai_site: bigmodel\n');
    expect(readPlanUsageConfig().zaiSite).toBe('bigmodel');
    invalidatePlanUsageConfig();
    writeFileSync(join(home, 'config.yaml'), 'usage:\n  zai_site: example.com\n');
    expect(readPlanUsageConfig().zaiSite).toBe('z.ai');
  });

  it('keeps access entries for known providers with allowed or denied', () => {
    writeFileSync(
      join(home, 'config.yaml'),
      'usage:\n  access:\n    copilot: allowed\n    kimi: denied\n    nobody: allowed\n    grok: maybe\n',
    );
    expect(readPlanUsageConfig().access).toEqual({ copilot: 'allowed', kimi: 'denied' });
  });

  it('keeps valid sources and drops invalid ones', () => {
    writeFileSync(
      join(home, 'config.yaml'),
      [
        'usage:',
        '  sources:',
        '    - { id: 3f9c2a1b, kind: hub, url: "https://hub.example.ts.net:8318/", label: Home hub }',
        '    - { id: 0a1b2c3d, kind: http, url: "http://127.0.0.1:9000/quota" }',
        '    - { id: 0a1b2c3e, kind: pool, url: "https://x.example.com" }',
        '    - { id: NOTHEX00, kind: http, url: "https://x.example.com" }',
        '    - { id: 0a1b2c3f, kind: http, url: "http://public.example.com" }',
        '    - { id: 3f9c2a1b, kind: http, url: "https://dup.example.com" }',
        '',
      ].join('\n'),
    );
    expect(readPlanUsageConfig().sources).toEqual([
      { id: '3f9c2a1b', kind: 'hub', url: 'https://hub.example.ts.net:8318', label: 'Home hub' },
      { id: '0a1b2c3d', kind: 'http', url: 'http://127.0.0.1:9000/quota', label: null },
    ]);
  });

  it('keeps at most 10 sources', () => {
    const lines = ['usage:', '  sources:'];
    for (let i = 0; i < 12; i += 1) lines.push(`    - { id: "0000000${i.toString(16)}", kind: http, url: "https://q${i}.example.com" }`);
    writeFileSync(join(home, 'config.yaml'), `${lines.join('\n')}\n`);
    expect(readPlanUsageConfig().sources).toHaveLength(10);
  });
});
