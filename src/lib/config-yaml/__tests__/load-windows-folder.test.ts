import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:path', async () => {
  const { win32 } = await vi.importActual<typeof import('node:path')>('node:path');
  return { ...win32, default: win32 };
});

describe('the config of a Windows app that starts outside a git checkout (PAN-8131)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('ends its search for a project at the root of the drive', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue('C:\\Users\\Jörg Test\\AppData\\Local\\Programs\\Overdeck');
    const { loadConfigNoMigration } = await import('../load.js');

    expect((await loadConfigNoMigration()).config.network.dataMode).toBe('normal');
  });
});
