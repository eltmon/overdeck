import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  deleteUsageCredential,
  hasUsageCredential,
  isUsageCredentialId,
  readUsageCredential,
  usageCredentialDir,
  writeUsageCredential,
} from '../credentials.js';

describe('usage credential store', () => {
  let home: string;
  const originalHome = process.env['OVERDECK_HOME'];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'plan-usage-credentials-'));
    process.env['OVERDECK_HOME'] = home;
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env['OVERDECK_HOME'];
    else process.env['OVERDECK_HOME'] = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  it('writes a credential readable only by the owner and reads it back', async () => {
    await writeUsageCredential('deepseek', 'sk-x');
    expect(await readUsageCredential('deepseek')).toBe('sk-x');
    expect(await hasUsageCredential('deepseek')).toBe(true);
    expect((await stat(join(usageCredentialDir(), 'deepseek'))).mode & 0o777).toBe(0o600);
    expect((await stat(usageCredentialDir())).mode & 0o777).toBe(0o700);
  });

  it('replaces a credential without leaving a .partial file', async () => {
    await writeUsageCredential('zai', 'first');
    await writeUsageCredential('zai', 'second');
    expect(await readUsageCredential('zai')).toBe('second');
    expect((await readdir(usageCredentialDir())).filter((name) => name.endsWith('.partial'))).toEqual([]);
  });

  it('refuses an id that escapes the store without echoing the value', async () => {
    expect(isUsageCredentialId('../x')).toBe(false);
    const error = await writeUsageCredential('../x', 'sk-secret-value').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain('sk-secret-value');
  });

  it('refuses an empty or oversized value without echoing it', async () => {
    await expect(writeUsageCredential('cursor', '')).rejects.toThrow('empty');
    const long = 'k'.repeat(4097);
    const error = await writeUsageCredential('cursor', long).catch((err: unknown) => err);
    expect((error as Error).message).not.toContain(long);
  });

  it('leaves config.yaml byte-identical', async () => {
    const config = join(home, 'config.yaml');
    const before = '# operator comment\nusage:\n  refresh_minutes: 15\n';
    await writeFile(config, before);
    await writeUsageCredential('minimax', 'mm-key');
    expect(await readFile(config, 'utf8')).toBe(before);
  });

  it('reads null for a missing credential and deletes idempotently', async () => {
    expect(await readUsageCredential('opencode-go')).toBeNull();
    expect(await hasUsageCredential('opencode-go')).toBe(false);
    await writeUsageCredential('opencode-go', 'oc-key\n');
    expect(await readUsageCredential('opencode-go')).toBe('oc-key');
    await deleteUsageCredential('opencode-go');
    await deleteUsageCredential('opencode-go');
    expect(await readUsageCredential('opencode-go')).toBeNull();
  });
});
