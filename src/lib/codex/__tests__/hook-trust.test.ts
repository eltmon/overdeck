import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { codexHookStateToml, mergeCodexHookState, readCodexHookState, withCodexHookTrust, writeCodexHookTrust } from '../hook-trust.js';

const HOOK = '/repo/.codex/hooks.json:stop:0:0';
const OTHER = '/home/me/.codex/hooks.json:pre_tool_use:0:0';

describe('Codex hook trust config (PAN-6975)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pan-hook-trust-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads only enabled and trusted_hash, and renders them back', () => {
    const path = join(dir, 'config.toml');
    writeFileSync(path, `[hooks.state."${HOOK}"]\nenabled = true\ntrusted_hash = "sha256:a"\nextra = 1\n`);
    const state = readCodexHookState(path);
    expect(state).toEqual({ [HOOK]: { enabled: true, trusted_hash: 'sha256:a' } });
    expect(codexHookStateToml(state)).toEqual(['', `[hooks.state."${HOOK}"]`, 'enabled = true', 'trusted_hash = "sha256:a"']);
    expect(readCodexHookState(join(dir, 'missing.toml'))).toEqual({});
  });

  it("lets the operator's entry win for a hook both name, and keeps the home's other entries", () => {
    expect(mergeCodexHookState(
      { [HOOK]: { trusted_hash: 'agent-stale' }, 'native:stop:0:0': { trusted_hash: 'native' } },
      { [HOOK]: { enabled: false, trusted_hash: 'op' }, [OTHER]: { trusted_hash: 'o' } },
    )).toEqual({
      [HOOK]: { enabled: false, trusted_hash: 'op' },
      [OTHER]: { trusted_hash: 'o' },
      'native:stop:0:0': { trusted_hash: 'native' },
    });
  });

  it('replaces the hash of an existing table and keeps every other line', () => {
    const original = [
      '# my settings',
      'model = "gpt-5"',
      '',
      '[hooks.state]',
      '',
      `[hooks.state."${HOOK}"] # trusted in March`,
      'enabled = true',
      'trusted_hash = "sha256:old"',
      '',
      '[projects."/y"]',
      'trust_level = "trusted"',
      '',
    ].join('\n');
    const next = withCodexHookTrust(original, [{ key: HOOK, hash: 'sha256:new' }]);
    expect(next).toBe(original.replace('sha256:old', 'sha256:new'));
  });

  it('appends a table for a hook the file has no entry for', () => {
    const original = 'model = "gpt-5"\n';
    expect(withCodexHookTrust(original, [{ key: HOOK, hash: 'sha256:new' }]))
      .toBe(`model = "gpt-5"\n\n[hooks.state."${HOOK}"]\ntrusted_hash = "sha256:new"\n`);
  });

  it('writes through a symlink, keeps the rest of the file byte for byte, and refuses an unparseable file', async () => {
    const real = join(dir, 'real.toml');
    const link = join(dir, 'config.toml');
    const original = `# keep me\n[notice]\nhide_rate_limit_model_nudge = true\n\n[hooks.state."${OTHER}"]\nenabled = true\ntrusted_hash = "sha256:o"\n`;
    writeFileSync(real, original);
    symlinkSync(real, link);

    await writeCodexHookTrust(link, [{ key: HOOK, hash: 'sha256:new' }]);

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    const written = readFileSync(real, 'utf-8');
    expect(written.startsWith(original)).toBe(true);
    expect(readCodexHookState(real)).toEqual({
      [OTHER]: { enabled: true, trusted_hash: 'sha256:o' },
      [HOOK]: { trusted_hash: 'sha256:new' },
    });

    writeFileSync(real, 'not = = toml');
    await expect(writeCodexHookTrust(link, [{ key: HOOK, hash: 'sha256:x' }])).rejects.toThrow('does not parse');
    expect(readFileSync(real, 'utf-8')).toBe('not = = toml');
  });

  it('refuses an edit that would not parse to the requested hash', async () => {
    const path = join(dir, 'config.toml');
    const original = `[hooks.state]\n"${HOOK}" = { trusted_hash = "sha256:inline" }\n`;
    writeFileSync(path, original);
    await expect(writeCodexHookTrust(path, [{ key: HOOK, hash: 'sha256:new' }])).rejects.toThrow();
    expect(readFileSync(path, 'utf-8')).toBe(original);
  });
});
