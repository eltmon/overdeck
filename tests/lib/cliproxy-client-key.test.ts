import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CliproxyError,
  ensureCliproxyClientKey,
  getCliproxyClientEnv,
  type CliproxyClientKeyDeps,
} from '../../src/lib/cliproxy.js';

const cliproxyDir = join(process.env.OVERDECK_HOME!, 'cliproxy');
const keyPath = join(cliproxyDir, 'client-key');
const configPath = join(cliproxyDir, 'config.yaml');

const SEEDED_KEY = ['seeded', 'client', 'key'].join('-');
const OTHER_KEY = ['other', 'client', 'key'].join('-');

function configListing(key: string): string {
  return `config-version: 8\naccess:\n  api-keys:\n    - ${key}\n`;
}

function stubDeps(overrides: Partial<CliproxyClientKeyDeps> = {}) {
  return {
    binaryCurrent: vi.fn(async () => true),
    writeConfig: vi.fn(async () => {}),
    ...overrides,
  };
}

async function rejection(promise: Promise<unknown>): Promise<CliproxyError> {
  const error = await promise.then(
    () => { throw new Error('expected a rejection'); },
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(CliproxyError);
  return error as CliproxyError;
}

beforeEach(async () => {
  await rm(cliproxyDir, { recursive: true, force: true });
  await mkdir(cliproxyDir, { recursive: true });
});

describe('ensureCliproxyClientKey', () => {
  it('returns the key without writing config when config.yaml already lists it', async () => {
    await writeFile(keyPath, `${SEEDED_KEY}\n`, { mode: 0o600 });
    await writeFile(configPath, configListing(SEEDED_KEY));
    const deps = stubDeps();
    expect(await ensureCliproxyClientKey(deps)).toBe(SEEDED_KEY);
    expect(deps.binaryCurrent).not.toHaveBeenCalled();
    expect(deps.writeConfig).not.toHaveBeenCalled();
  });

  it('fast path resets a 0644 client-key to 0600', async () => {
    await writeFile(keyPath, `${SEEDED_KEY}\n`, { mode: 0o644 });
    await chmod(keyPath, 0o644);
    await writeFile(configPath, configListing(SEEDED_KEY));
    const deps = stubDeps();
    expect(await ensureCliproxyClientKey(deps)).toBe(SEEDED_KEY);
    // POSIX mode bits only; Windows has no 0600 distinction.
    if (process.platform !== 'win32') expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
    expect(deps.binaryCurrent).not.toHaveBeenCalled();
    expect(deps.writeConfig).not.toHaveBeenCalled();
  });

  it('writes the config when the key is missing and the binary is current', async () => {
    const written = ['written', 'client', 'key'].join('-');
    const deps = stubDeps({
      writeConfig: vi.fn(async () => {
        await writeFile(keyPath, `${written}\n`, { mode: 0o600 });
        await writeFile(configPath, configListing(written));
      }),
    });
    expect(await ensureCliproxyClientKey(deps)).toBe(written);
    expect(deps.writeConfig).toHaveBeenCalledTimes(1);
  });

  it('rejects without writing config when the binary is not current', async () => {
    const deps = stubDeps({ binaryCurrent: vi.fn(async () => false) });
    const error = await rejection(ensureCliproxyClientKey(deps));
    expect(error.message).toContain('Overdeck gets it by itself. Try again in a few minutes.');
    expect(error.message).not.toMatch(/\bpan\b/);
    expect(deps.writeConfig).not.toHaveBeenCalled();
  });

  it('rejects with CliproxyError when no key exists afterwards', async () => {
    await writeFile(configPath, configListing(SEEDED_KEY));
    const deps = stubDeps();
    const error = await rejection(ensureCliproxyClientKey(deps));
    expect(error.message).not.toContain(SEEDED_KEY);
    expect(deps.writeConfig).toHaveBeenCalledTimes(1);
  });

  it('rejects when writeConfig rejects, even though a key file exists', async () => {
    await writeFile(keyPath, `${SEEDED_KEY}\n`, { mode: 0o600 });
    const deps = stubDeps({ writeConfig: vi.fn(async () => { throw new Error('disk full'); }) });
    const error = await rejection(ensureCliproxyClientKey(deps));
    expect(error.message).toContain('could not write the CLIProxy config');
    expect(error.message).not.toContain(SEEDED_KEY);
  });

  it('rejects when writeConfig leaves config.yaml without the key', async () => {
    await writeFile(keyPath, `${SEEDED_KEY}\n`, { mode: 0o600 });
    const deps = stubDeps({
      writeConfig: vi.fn(async () => { await writeFile(configPath, configListing(OTHER_KEY)); }),
    });
    const error = await rejection(ensureCliproxyClientKey(deps));
    expect(error.message).toContain('client key is unavailable');
    expect(error.message).not.toContain(SEEDED_KEY);
    expect(error.message).not.toContain(OTHER_KEY);
  });

  it('concurrent first-use callers share one config write', async () => {
    const written = ['shared', 'client', 'key'].join('-');
    const deps = stubDeps({
      writeConfig: vi.fn(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        await writeFile(keyPath, `${written}\n`, { mode: 0o600 });
        await writeFile(configPath, configListing(written));
      }),
    });
    const keys = await Promise.all([1, 2, 3].map(() => ensureCliproxyClientKey(deps)));
    expect(keys).toEqual([written, written, written]);
    expect(deps.writeConfig).toHaveBeenCalledTimes(1);
  });

  it('an empty client-key rejects with a message naming the file', async () => {
    await writeFile(keyPath, '', { mode: 0o600 });
    const deps = stubDeps();
    const error = await rejection(ensureCliproxyClientKey(deps));
    expect(error.message).toContain(`delete ${keyPath} and run pan restart --cliproxy`);
    expect(deps.writeConfig).not.toHaveBeenCalled();
    expect(await readFile(keyPath, 'utf8')).toBe('');
  });
});

describe('getCliproxyClientEnv', () => {
  it('getCliproxyClientEnv returns ANTHROPIC_AUTH_TOKEN from the client-key file', async () => {
    await writeFile(keyPath, `${SEEDED_KEY}\n`, { mode: 0o600 });
    await writeFile(configPath, configListing(SEEDED_KEY));
    const pending = getCliproxyClientEnv();
    expect(pending).toBeInstanceOf(Promise);
    expect(await pending).toEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317',
      ANTHROPIC_AUTH_TOKEN: SEEDED_KEY,
    });
  });
});
