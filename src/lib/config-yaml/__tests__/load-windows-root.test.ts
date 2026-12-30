import { afterEach, describe, expect, it, vi } from 'vitest';

const looked: string[] = [];

vi.mock('path', async (importOriginal) => {
  const { win32 } = await importOriginal<typeof import('node:path')>();
  return { ...win32, default: win32 };
});
vi.mock('fs/promises', async (importOriginal) => {
  // Through the event loop, so that a search without an end runs into the test's time limit.
  const missing = (path: string) => new Promise<never>((_, reject) => setImmediate(() => {
    looked.push(path);
    reject(Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' }));
  }));
  return { ...(await importOriginal<typeof import('node:fs/promises')>()), stat: missing, readFile: missing };
});

const { clearConfigCache, loadConfigNoMigration } = await import('../load.js');

afterEach(() => {
  clearConfigCache();
  vi.restoreAllMocks();
});

describe('loadConfigNoMigration on Windows', () => {
  it('stops at the drive when no folder above is a git repository', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue('C:\\Users\\Jörg Test');
    const { config } = await loadConfigNoMigration();
    expect(config.network.dataMode).toBe('normal');
    expect(looked).toContain('C:\\.git');
  });
});
