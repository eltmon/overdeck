import { describe, expect, it, vi } from 'vitest';

import { grantOptionalPermissions, undeclaredAccess } from '../grants.js';
import type { StoredExtension, StoredProfileExtension } from '../install-store.js';

// PAN-6048 D-10: a grant names only access the manifest declares.

const ID = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const MANIFEST = {
  manifest_version: 3,
  permissions: ['storage'],
  host_permissions: ['https://docs.test/*'],
  optional_permissions: ['bookmarks', 'https://maps.test/*'],
  optional_host_permissions: ['https://*.example.com/*'],
};

describe('undeclaredAccess', () => {
  it('accepts declared permissions and origins a declared pattern covers', () => {
    expect(undeclaredAccess(MANIFEST, { permissions: ['bookmarks', 'storage'], hostPermissions: ['https://a.example.com/*', 'https://maps.test/*', 'https://docs.test/*'] })).toEqual([]);
  });

  it('names every undeclared entry', () => {
    expect(undeclaredAccess(MANIFEST, { permissions: ['debugger', 'bookmarks'], hostPermissions: ['<all_urls>', 'https://bank.test/*', 'not-a-pattern'] })).toEqual([
      'debugger',
      '<all_urls>',
      'https://bank.test/*',
      'not-a-pattern',
    ]);
  });
});

describe('grantOptionalPermissions', () => {
  function store() {
    const install: StoredExtension = { extensionId: ID, source: 'unpacked', sourcePath: '/a', version: '1', manifest: MANIFEST, installedAt: 1, updatedAt: 1 };
    let row: StoredProfileExtension | null = null;
    const setProfileState = vi.fn(async (profileId: string, extensionId: string, patch: { granted?: StoredProfileExtension['granted'] }) => {
      row = { profileId, extensionId, enabled: true, pinned: false, granted: patch.granted ?? { permissions: [], hostPermissions: [] }, updatedAt: 1 };
    });
    return { getInstall: async (id: string) => (id === ID ? install : null), getProfileState: async () => row, setProfileState };
  }
  const runtime = () => ({ status: () => ({ profileId: 'default', state: 'loaded' as const, message: null }), reload: vi.fn(async () => undefined) });

  it('stores a declared grant and reloads the extension', async () => {
    const s = store();
    const r = runtime();
    await expect(grantOptionalPermissions(s, r, 'default', ID, { permissions: ['bookmarks'], hostPermissions: ['https://a.example.com/*'] })).resolves.toEqual({
      permissions: ['bookmarks'],
      hostPermissions: ['https://a.example.com/*'],
    });
    expect(r.reload).toHaveBeenCalledWith(ID);
  });

  it('refuses anything undeclared, storing nothing', async () => {
    const s = store();
    const r = runtime();
    await expect(grantOptionalPermissions(s, r, 'default', ID, { permissions: ['debugger'], hostPermissions: [] })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(grantOptionalPermissions(s, r, 'default', 'nngceckbapebfimnlniiiahkandclblb', { permissions: [], hostPermissions: [] })).rejects.toMatchObject({ code: 'not_found' });
    expect(s.setProfileState).not.toHaveBeenCalled();
    expect(r.reload).not.toHaveBeenCalled();
  });
});
