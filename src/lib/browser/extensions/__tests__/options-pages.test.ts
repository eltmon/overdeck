import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { extensionPageUrl, makeExtensionSeams } from '../../host-extension-seams.js';
import type { StoredExtension, StoredProfileExtension } from '../install-store.js';
import type { AdoptionInternals } from '../page-adoption.js';

// PAN-6048 WI-16: options pages open in a new tab through the host seam (§5.11).

const A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const OWNER = { kind: 'issue', issueId: 'PAN-1' } as const;

function seams(options: { enabled: boolean }) {
  const goto = vi.fn(async () => null);
  const opened: unknown[] = [];
  const internals = {
    tabs: new Map(),
    manager: {
      open: (input: unknown) => {
        opened.push(input);
        return Effect.succeed({ tabId: 'tab-9' } as unknown as BrowserTabSnapshot);
      },
      close: () => Effect.void,
      popupBlocked: () => Effect.void,
    },
    createTab: vi.fn(async () => ({ page: { goto } }) as never),
    persistNewTab: vi.fn(),
    atTabLimit: async () => false,
    warn: vi.fn(),
  } as unknown as AdoptionInternals;
  const store = {
    listProfileStates: async () => [],
    getInstall: async (extensionId: string) => ({ extensionId }) as unknown as StoredExtension,
    getProfileState: async () => ({ enabled: options.enabled }) as unknown as StoredProfileExtension,
  };
  const made = makeExtensionSeams({
    warn: () => undefined,
    adoption: { internals: () => internals, hostCreationsSettled: async () => undefined },
    runtimeDeps: { store },
  });
  return { made, internals, opened, goto };
}

describe('openExtensionPage (PAN-6048 §5.11)', () => {
  it('opens the page in a new tab of the same owner and profile', async () => {
    const { made, internals, opened, goto } = seams({ enabled: true });
    const snapshot = await Effect.runPromise(made.service.openExtensionPage({ owner: OWNER, profileId: 'default', extensionId: A, page: '/options/index.html' }));
    expect(snapshot).toEqual({ tabId: 'tab-9' });
    expect(opened).toEqual([{ owner: OWNER, profileId: 'default' }]);
    expect(internals.persistNewTab).toHaveBeenCalledWith({ tabId: 'tab-9' }, `chrome-extension://${A}/options/index.html`);
    expect(goto).toHaveBeenCalledWith(`chrome-extension://${A}/options/index.html`, { waitUntil: 'commit' });
  });

  it('refuses an extension that is off in the profile with not_found and opens no tab', async () => {
    const { made, opened } = seams({ enabled: false });
    const error = await Effect.runPromise(Effect.flip(made.service.openExtensionPage({ owner: OWNER, profileId: 'default', extensionId: A, page: 'options.html' })));
    expect(error.code).toBe('not_found');
    expect(opened).toEqual([]);
  });

  it('refuses a page outside the extension with invalid_input', async () => {
    const { made, opened } = seams({ enabled: true });
    const error = await Effect.runPromise(Effect.flip(made.service.openExtensionPage({ owner: OWNER, profileId: 'default', extensionId: A, page: '../x.html' })));
    expect(error.code).toBe('invalid_input');
    expect(opened).toEqual([]);
  });

  it('builds the page URL only inside the extension', () => {
    expect(extensionPageUrl(A, 'options.html')).toBe(`chrome-extension://${A}/options.html`);
    expect(extensionPageUrl(A, 'a b/c.html')).toBe(`chrome-extension://${A}/a%20b/c.html`);
    expect(extensionPageUrl(A, '../x.html')).toBeNull();
    expect(extensionPageUrl('not-an-id', 'options.html')).toBeNull();
  });
});
