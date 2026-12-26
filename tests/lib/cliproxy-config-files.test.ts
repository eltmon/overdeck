import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configAcceptsClientKey,
  EmptyClientKeyError,
  ensureClientKeyFile,
  generateManagementKey,
  readClientKeyFile,
  readConfigExtraFile,
  readManagementKeyFile,
  writeCliproxyConfig,
  writeManagementKeyFile,
} from '../../src/lib/cliproxy-config-files.js';
import { parse as parseYaml } from 'yaml';

const fsControl = vi.hoisted(() => ({ linkError: null as string | null, failFallbackWrite: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    // Simulate a filesystem without hard links (the 'wx' fallback path).
    link: async (...args: Parameters<typeof actual.link>) => {
      if (fsControl.linkError) {
        throw Object.assign(new Error(`simulated ${fsControl.linkError}`), { code: fsControl.linkError });
      }
      return actual.link(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const [path, flags] = args;
      if (fsControl.failFallbackWrite && flags === 'wx' && !String(path).endsWith('.tmp')) {
        handle.writeFile = async () => { throw Object.assign(new Error('simulated ENOSPC'), { code: 'ENOSPC' }); };
      }
      return handle;
    },
  };
});

/** POSIX mode bits; Windows has no 0600 distinction and the code skips chmod there. */
async function expectMode0600(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  expect((await stat(path)).mode & 0o777).toBe(0o600);
}

let dir: string;

beforeEach(async () => {
  fsControl.linkError = null;
  fsControl.failFallbackWrite = false;
  dir = await mkdtemp(join(tmpdir(), 'pan-cliproxy-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('management key file', () => {
  it('reads a trimmed management key and returns null when missing or empty', async () => {
    const keyPath = join(dir, 'management-key');
    expect(await readManagementKeyFile(keyPath)).toBeNull();
    await writeFile(keyPath, '');
    expect(await readManagementKeyFile(keyPath)).toBeNull();
    await writeFile(keyPath, 'abc\n');
    expect(await readManagementKeyFile(keyPath)).toBe('abc');
  });

  it('writes the management key file with mode 0600', async () => {
    const keyPath = join(dir, 'management-key');
    await writeFile(keyPath, 'old', { mode: 0o664 });
    await writeManagementKeyFile(keyPath, 'new-key');
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
    expect(await readManagementKeyFile(keyPath)).toBe('new-key');
  });

  it('generates a 32-character base64url key', () => {
    const key = generateManagementKey();
    expect(key).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(generateManagementKey()).not.toBe(key);
  });
});

describe('client key file', () => {
  const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

  it('ensureClientKeyFile creates a 43-character base64url key with mode 0600', async () => {
    const keyPath = join(dir, 'client-key');
    const key = await ensureClientKeyFile(keyPath);
    expect(key).toMatch(KEY_PATTERN);
    expect((await readFile(keyPath, 'utf8')).trim()).toBe(key);
    await expectMode0600(keyPath);
    expect(await ensureClientKeyFile(keyPath)).toBe(key);
  });

  it('ensureClientKeyFile returns the existing key and resets a 0664 file to 0600', async () => {
    const keyPath = join(dir, 'client-key');
    const stored = ['stored', 'client', 'key'].join('-');
    await writeFile(keyPath, `${stored}\n`, { mode: 0o664 });
    await chmod(keyPath, 0o664);
    expect(await ensureClientKeyFile(keyPath)).toBe(stored);
    await expectMode0600(keyPath);
  });

  it('readClientKeyFile resets a 0644 key file to 0600 and returns its key', async () => {
    const keyPath = join(dir, 'client-key');
    const stored = ['read', 'client', 'key'].join('-');
    await writeFile(keyPath, `  ${stored}\n`, { mode: 0o644 });
    await chmod(keyPath, 0o644);
    expect(await readClientKeyFile(keyPath)).toBe(stored);
    await expectMode0600(keyPath);
  });

  it('readClientKeyFile returns null for a missing file', async () => {
    expect(await readClientKeyFile(join(dir, 'client-key'))).toBeNull();
  });

  it.each(['', '  \n\t\n'])(
    'readClientKeyFile and ensureClientKeyFile reject with EmptyClientKeyError for an empty or whitespace-only file and leave it unchanged (%j)',
    async (content) => {
      const keyPath = join(dir, 'client-key');
      await writeFile(keyPath, content, { mode: 0o600 });
      await expect(readClientKeyFile(keyPath)).rejects.toBeInstanceOf(EmptyClientKeyError);
      await expect(ensureClientKeyFile(keyPath)).rejects.toMatchObject({
        _tag: 'EmptyClientKeyError',
        path: keyPath,
      });
      expect(await readFile(keyPath, 'utf8')).toBe(content);
    },
  );

  it('concurrent ensureClientKeyFile calls return one key', async () => {
    const keyPath = join(dir, 'client-key');
    const keys = await Promise.all(Array.from({ length: 8 }, () => ensureClientKeyFile(keyPath)));
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(KEY_PATTERN);
    expect((await readFile(keyPath, 'utf8')).trim()).toBe(keys[0]);
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it.each(['EPERM', 'ENOTSUP'])('without hard links (%s) ensureClientKeyFile writes the key with an exclusive create', async (code) => {
    fsControl.linkError = code;
    const keyPath = join(dir, 'client-key');
    const key = await ensureClientKeyFile(keyPath);
    expect(key).toMatch(KEY_PATTERN);
    expect((await readFile(keyPath, 'utf8')).trim()).toBe(key);
    await expectMode0600(keyPath);
    expect(await ensureClientKeyFile(keyPath)).toBe(key);
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('a failed fallback write removes the target instead of leaving an empty key file', async () => {
    fsControl.linkError = 'EPERM';
    fsControl.failFallbackWrite = true;
    const keyPath = join(dir, 'client-key');
    await expect(ensureClientKeyFile(keyPath)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(await readdir(dir)).toEqual([]);

    fsControl.failFallbackWrite = false;
    expect(await ensureClientKeyFile(keyPath)).toMatch(KEY_PATTERN);
  });

  it('configAcceptsClientKey is true only when access.api-keys lists the key', async () => {
    const configPath = join(dir, 'config.yaml');
    const listed = ['listed', 'client', 'key'].join('-');
    const unlisted = ['unlisted', 'client', 'key'].join('-');
    expect(await configAcceptsClientKey(configPath, listed)).toBe(false);
    await writeFile(configPath, `access:\n  api-keys:\n    - other\n    - ${listed}\n`);
    expect(await configAcceptsClientKey(configPath, listed)).toBe(true);
    expect(await configAcceptsClientKey(configPath, unlisted)).toBe(false);
    await writeFile(configPath, `api-keys:\n  - ${listed}\n`);
    expect(await configAcceptsClientKey(configPath, listed)).toBe(false);
    await writeFile(configPath, 'access: [not valid');
    expect(await configAcceptsClientKey(configPath, listed)).toBe(false);
  });
});

describe('readConfigExtraFile', () => {
  it('invalid extra YAML is ignored with a log line', async () => {
    const extraPath = join(dir, 'config.extra.yaml');
    await writeFile(extraPath, 'not: [valid');
    const log = vi.fn();
    expect(await readConfigExtraFile(extraPath, log)).toEqual({});
    expect(log).toHaveBeenCalledWith('[cliproxy] config.extra.yaml is not valid YAML; ignoring it');
  });

  it('a non-mapping extra file is ignored with a log line', async () => {
    const extraPath = join(dir, 'config.extra.yaml');
    await writeFile(extraPath, '- one\n- two\n');
    const log = vi.fn();
    expect(await readConfigExtraFile(extraPath, log)).toEqual({});
    expect(log).toHaveBeenCalledWith('[cliproxy] config.extra.yaml is not a YAML mapping; ignoring it');
  });

  it('returns {} for a missing or whitespace-only file and parses a mapping', async () => {
    const extraPath = join(dir, 'config.extra.yaml');
    const log = vi.fn();
    expect(await readConfigExtraFile(extraPath, log)).toEqual({});
    await writeFile(extraPath, '  \n');
    expect(await readConfigExtraFile(extraPath, log)).toEqual({});
    await writeFile(extraPath, 'routing:\n  session-affinity-ttl: 2h\n');
    expect(await readConfigExtraFile(extraPath, log)).toEqual({ routing: { 'session-affinity-ttl': '2h' } });
    expect(log).not.toHaveBeenCalled();
  });
});

describe('writeCliproxyConfig', () => {
  function opts(log = vi.fn()) {
    return {
      configPath: join(dir, 'config.yaml'),
      extraPath: join(dir, 'config.extra.yaml'),
      keyPath: join(dir, 'management-key'),
      host: '127.0.0.1',
      port: 18317,
      clientKeyPath: join(dir, 'client-key'),
      authDir: join(dir, 'auth'),
      geminiApiKey: null,
      log,
    };
  }

  it('writeCliproxyConfig creates the client key and lists it in access.api-keys', async () => {
    const result = await writeCliproxyConfig(opts());
    const key = (await readFile(join(dir, 'client-key'), 'utf8')).trim();
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result.activeClientKey).toBe(key);
    const config = parseYaml(await readFile(join(dir, 'config.yaml'), 'utf8')) as {
      access: { 'api-keys': string[] };
    };
    expect(config.access['api-keys']).toContain(key);
    expect(await configAcceptsClientKey(join(dir, 'config.yaml'), key)).toBe(true);
  });

  it('creates the management key file with mode 0600 when missing and reuses it after', async () => {
    const first = await writeCliproxyConfig(opts());
    expect(first.wrote).toBe(true);
    expect((await stat(join(dir, 'management-key'))).mode & 0o777).toBe(0o600);
    expect(await readManagementKeyFile(join(dir, 'management-key'))).toBe(first.activeManagementKey);

    const second = await writeCliproxyConfig(opts());
    expect(second.activeManagementKey).toBe(first.activeManagementKey);
    expect(second.wrote).toBe(false);
    const config = parseYaml(await readFile(join(dir, 'config.yaml'), 'utf8')) as Record<string, any>;
    expect(config['config-version']).toBe(8);
    expect(config.management['secret-key']).toBe(first.activeManagementKey);
  });

  it('writes config.yaml with mode 0600 and tightens an existing 0664 file', async () => {
    const configPath = join(dir, 'config.yaml');
    await writeFile(configPath, 'port: 8317\n', { mode: 0o664 });
    expect((await stat(configPath)).mode & 0o777).not.toBe(0o600);
    const result = await writeCliproxyConfig(opts());
    expect(result.wrote).toBe(true);
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
  });

  it('does not rewrite config.yaml after cliproxy hashed the secret-key', async () => {
    const configPath = join(dir, 'config.yaml');
    await writeCliproxyConfig(opts());
    const text = await readFile(configPath, 'utf8');
    const hashed = text.replace(/secret-key: .*/, 'secret-key: $2a$10$abcdefghijklmnopqrstuv');
    expect(hashed).not.toBe(text);
    await writeFile(configPath, hashed);

    const again = await writeCliproxyConfig(opts());
    expect(again.wrote).toBe(false);
    expect(await readFile(configPath, 'utf8')).toBe(hashed);
  });

  it('extra plaintext secret-key is written back to the key file', async () => {
    await writeManagementKeyFile(join(dir, 'management-key'), 'old-file-key');
    await writeFile(join(dir, 'config.extra.yaml'), 'remote-management:\n  secret-key: extra-plain-key\n');
    const result = await writeCliproxyConfig(opts());
    expect(result.activeManagementKey).toBe('extra-plain-key');
    expect(await readManagementKeyFile(join(dir, 'management-key'))).toBe('extra-plain-key');
  });

  it('logs builder warnings with the cliproxy prefix', async () => {
    const log = vi.fn();
    await writeFile(join(dir, 'config.extra.yaml'), 'management:\n  secret-key: $2a$10$abcdefghijklmnopqrstuv\n');
    await writeCliproxyConfig(opts(log));
    expect(log).toHaveBeenCalledWith(
      '[cliproxy] config.extra.yaml management secret-key is a bcrypt hash; using the key in management-key instead',
    );
  });
});
