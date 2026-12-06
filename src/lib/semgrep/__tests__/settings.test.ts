import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_NORMALIZED_SECURITY } from '../../config-yaml/semgrep.js';
import { SEMGREP_VERSION } from '../install.js';
import { readSemgrepSettings, saveSemgrepSettings, SemgrepSettingsValidationError } from '../settings.js';

describe('semgrep settings door (PAN-4594)', () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'semgrep-settings-'));
    configPath = join(dir, 'config.yaml');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads defaults when config.yaml has no security block', async () => {
    const view = await readSemgrepSettings({ configPath, env: {} });
    expect(view).toEqual({
      ...DEFAULT_NORMALIZED_SECURITY.semgrep,
      pinnedVersion: SEMGREP_VERSION,
      tokenConfigured: false,
      tokenSource: 'none',
    });
  });

  it('preserves comments and unrelated keys', async () => {
    await writeFile(
      configPath,
      ['# keep me', 'jev:', '  model: jev-1.13-free', 'security:', '  semgrep:', '    mcp: true', ''].join('\n'),
    );

    await saveSemgrepSettings({ gate: 'blocking' }, { configPath });

    const text = await readFile(configPath, 'utf8');
    expect(text).toContain('# keep me');
    expect(text).toContain('jev:');
    expect(text).toContain('model: jev-1.13-free');
    expect(text).toContain('mcp: true');
    expect(text).toContain('gate: blocking');
  });

  it('rejects an invalid value without writing', async () => {
    await writeFile(configPath, 'security:\n  semgrep:\n    gate: advisory\n');
    const original = await readFile(configPath, 'utf8');

    const error = await saveSemgrepSettings({ gate: 'strict' }, { configPath }).catch((e) => e);
    expect(error).toBeInstanceOf(SemgrepSettingsValidationError);
    expect((error as Error).message).toContain('security.semgrep.gate');

    expect(await readFile(configPath, 'utf8')).toBe(original);
  });

  it('rejects unknown keys and empty configs', async () => {
    await writeFile(configPath, 'security:\n  semgrep:\n    gate: advisory\n');
    const original = await readFile(configPath, 'utf8');

    expect(() => saveSemgrepSettings({ foo: 1 }, { configPath })).toThrow(SemgrepSettingsValidationError);
    await expect(saveSemgrepSettings({ configs: [] }, { configPath })).rejects.toBeInstanceOf(SemgrepSettingsValidationError);

    expect(await readFile(configPath, 'utf8')).toBe(original);
  });

  it('replaces a null security node', async () => {
    await writeFile(configPath, 'security:\n');

    await saveSemgrepSettings({ enabled: true }, { configPath });

    const view = await readSemgrepSettings({ configPath });
    expect(view.enabled).toBe(true);
  });

  it('refuses to write a file with a YAML syntax error', async () => {
    await writeFile(configPath, 'jev: [unclosed\n');
    const original = await readFile(configPath, 'utf8');

    await expect(saveSemgrepSettings({ enabled: true }, { configPath })).rejects.toBeInstanceOf(SemgrepSettingsValidationError);
    await expect(readSemgrepSettings({ configPath })).rejects.toBeInstanceOf(SemgrepSettingsValidationError);

    expect(await readFile(configPath, 'utf8')).toBe(original);
  });

  it('PAN-5720: a syntax error names its position, never the file\'s text (read and save)', async () => {
    const canary = ['sk', 'CANARY', 'semgrep', '0123456789'].join('-');
    await writeFile(configPath, `jev: [${canary}\n`);
    for (const attempt of [readSemgrepSettings({ configPath }), saveSemgrepSettings({ enabled: true }, { configPath })]) {
      const error = await attempt.then(() => null, (e: Error) => e);
      expect(error).toBeInstanceOf(SemgrepSettingsValidationError);
      expect(error!.message).toMatch(/line \d+/);
      expect(error!.message).not.toContain('CANARY');
    }
  });

  it('writes configs as a YAML sequence', async () => {
    await saveSemgrepSettings({ configs: [' p/default ', 'rules/x.yml'] }, { configPath });

    const view = await readSemgrepSettings({ configPath });
    expect(view.configs).toEqual(['p/default', 'rules/x.yml']);
  });

  it('rejects a config that only becomes a leading dash after trimming', async () => {
    await writeFile(configPath, 'security:\n  semgrep:\n    gate: advisory\n');
    const original = await readFile(configPath, 'utf8');

    await expect(saveSemgrepSettings({ configs: [' -bad'] }, { configPath })).rejects.toBeInstanceOf(SemgrepSettingsValidationError);

    expect(await readFile(configPath, 'utf8')).toBe(original);
  });

  it('returns only safe token state for literal and environment-reference credentials', async () => {
    const token = 'a'.repeat(64);
    await writeFile(configPath, `api_keys:\n  semgrep: ${token}\n`);
    const literalView = await readSemgrepSettings({ configPath, env: {} });
    expect(literalView).toMatchObject({ tokenConfigured: true, tokenSource: 'config' });
    expect(JSON.stringify(literalView)).not.toContain(token);

    await writeFile(configPath, 'api_keys:\n  semgrep: $SEMGREP_TOKEN_FOR_TEST\n');
    const referenceView = await readSemgrepSettings({ configPath, env: { SEMGREP_TOKEN_FOR_TEST: token } });
    expect(referenceView).toMatchObject({ tokenConfigured: true, tokenSource: 'config' });
    expect(JSON.stringify(referenceView)).not.toContain(token);
  });

  it('atomically saves tier and token, preserves comments and unrelated keys, and writes mode 0600', async () => {
    const token = 'b'.repeat(64);
    await writeFile(configPath, '# keep\napi_keys:\n  github: existing\nsecurity:\n  semgrep:\n    enabled: true\n', { mode: 0o644 });

    const view = await saveSemgrepSettings({ tier: 'platform', token }, { configPath, env: {} });

    const text = await readFile(configPath, 'utf8');
    expect(text).toContain('# keep');
    expect(text).toContain('github: existing');
    expect(text).toContain('tier: platform');
    expect(text).toContain(`semgrep: ${token}`);
    expect(view).toMatchObject({ tier: 'platform', tokenConfigured: true, tokenSource: 'config' });
    expect(JSON.stringify(view)).not.toContain(token);
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['upper-case', 'A'.repeat(64)],
    ['short', 'a'.repeat(63)],
    ['long', 'a'.repeat(65)],
    ['non-string', 42],
    ['undefined', undefined],
  ])('rejects a %s token before writing', async (_name, token) => {
    await writeFile(configPath, 'security:\n  semgrep:\n    tier: local\n');
    const original = await readFile(configPath, 'utf8');
    expect(() => saveSemgrepSettings({ token }, { configPath, env: {} })).toThrow(SemgrepSettingsValidationError);
    expect(await readFile(configPath, 'utf8')).toBe(original);
  });

  it('deletes only the file-held token and reports an environment fallback', async () => {
    const fileToken = 'c'.repeat(64);
    const environmentToken = 'd'.repeat(64);
    await writeFile(configPath, `api_keys:\n  github: keep\n  semgrep: ${fileToken}\nsecurity:\n  semgrep:\n    tier: platform\n`);

    const view = await saveSemgrepSettings({ token: null }, { configPath, env: { SEMGREP_APP_TOKEN: environmentToken } });

    const text = await readFile(configPath, 'utf8');
    expect(text).toContain('github: keep');
    expect(text).not.toContain(fileToken);
    expect(text).not.toContain(environmentToken);
    expect(view).toMatchObject({ tier: 'platform', tokenConfigured: true, tokenSource: 'environment' });
  });
});
