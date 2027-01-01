import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node:fs', () => ({ existsSync: vi.fn() }));
vi.mock('node:fs/promises', () => ({ mkdir: vi.fn(async () => undefined) }));
vi.mock('node:os', () => ({ homedir: vi.fn() }));

describe('getDefaultCwd', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it('returns ~/Projects when it exists', async () => {
    const { existsSync } = await import('node:fs');
    const { homedir } = await import('node:os');
    vi.mocked(homedir).mockReturnValue('/home/test');
    vi.mocked(existsSync).mockReturnValue(true);

    const { getDefaultCwd } = await import('../default-cwd.js');
    expect(getDefaultCwd()).toBe('/home/test/Projects');
    expect(existsSync).toHaveBeenCalledWith('/home/test/Projects');
  });

  it('falls back to $HOME when ~/Projects does not exist', async () => {
    const { existsSync } = await import('node:fs');
    const { homedir } = await import('node:os');
    vi.mocked(homedir).mockReturnValue('/home/test');
    vi.mocked(existsSync).mockReturnValue(false);

    const { getDefaultCwd } = await import('../default-cwd.js');
    expect(getDefaultCwd()).toBe('/home/test');
  });
});

describe('newConversationFolder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  async function folderOn(platform: NodeJS.Platform, projectsExists: boolean, made = true) {
    const { existsSync } = await import('node:fs');
    const { mkdir } = await import('node:fs/promises');
    const { homedir } = await import('node:os');
    vi.mocked(homedir).mockReturnValue('/home/Jörg Test');
    vi.mocked(existsSync).mockReturnValue(projectsExists);
    vi.mocked(mkdir).mockImplementation(async () => { if (!made) throw new Error('EPERM'); return undefined; });
    const { newConversationFolder } = await import('../default-cwd.js');
    return { folder: await newConversationFolder(platform), calls: vi.mocked(mkdir).mock.calls };
  }

  it('makes ~/Projects on Windows when it is missing', async () => {
    const { folder, calls } = await folderOn('win32', false);
    expect(folder).toBe('/home/Jörg Test/Projects');
    expect(calls).toEqual([['/home/Jörg Test/Projects', { recursive: true }]]);
  });

  it('makes nothing when the folder is there, or on another system', async () => {
    expect(await folderOn('win32', true)).toEqual({ folder: '/home/Jörg Test/Projects', calls: [] });
    expect(await folderOn('linux', false)).toEqual({ folder: '/home/Jörg Test', calls: [] });
    expect(await folderOn('darwin', false)).toEqual({ folder: '/home/Jörg Test', calls: [] });
  });

  it('starts in the profile when the folder cannot be made', async () => {
    expect((await folderOn('win32', false, false)).folder).toBe('/home/Jörg Test');
  });
});
