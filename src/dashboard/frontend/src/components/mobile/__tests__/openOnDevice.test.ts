import { describe, expect, it, vi } from 'vitest';

import { localPreviewMessage, openOnDevice, runOpenOnDevice } from '../browser/openOnDevice';
import type { PhoneCapabilities } from '../phoneCapabilities';

// PAN-6051 WI-18 (D-11, D-12): when Open on this device works, and what it says when it cannot.

const APP: PhoneCapabilities = { machineLabel: 'workstation', openLocalPreview: vi.fn(async () => ({ kind: 'opened' as const })) };
const context = (capabilities: PhoneCapabilities | null = APP) => ({ capabilities, machineLabel: 'workstation' });

describe('openOnDevice', () => {
  it('opens a local tab on the machine loopback in the app', () => {
    expect(openOnDevice({ url: 'http://localhost:5173/', executionHost: { kind: 'local' } }, context())).toEqual({ kind: 'open' });
  });

  it('says why for each unsupported case', () => {
    expect(openOnDevice({ url: 'http://localhost:5173/' }, context(null))).toEqual({ kind: 'message', text: 'Open on this device needs the Overdeck app.' });
    expect(openOnDevice({ url: 'https://example.com/' }, context())).toEqual({
      kind: 'message',
      text: "Open on this device opens only dev servers on workstation's localhost.",
    });
    expect(openOnDevice({ url: 'http://localhost:5173/', executionHost: { kind: 'linked', environmentId: 'env-lap', label: 'laptop' } }, context())).toEqual({
      kind: 'message',
      text: "This tab browses laptop's network. Open it from that machine's phone link.",
    });
    expect(localPreviewMessage({ kind: 'unsupported', reason: 'ios-version' })).toBe('Open on this device needs iOS 17 or later.');
    expect(localPreviewMessage({ kind: 'unsupported', reason: 'webview-features' })).toBe('Update Android System WebView to open dev servers on this device.');
    expect(localPreviewMessage({ kind: 'failed', message: 'boom' })).toBe('boom');
    expect(localPreviewMessage({ kind: 'opened' })).toBeNull();
  });
});

describe('runOpenOnDevice', () => {
  it("says the machine's switch is off before asking the phone", async () => {
    const openLocalPreview = vi.fn(async () => ({ kind: 'opened' as const }));
    const text = await runOpenOnDevice({ url: 'http://localhost:5173/' }, context({ machineLabel: 'workstation', openLocalPreview }), async () => false);
    expect(text).toBe('Open on this device is turned off in Settings → Browser → Network on workstation.');
    expect(openLocalPreview).not.toHaveBeenCalled();
  });

  it('opens the preview and maps what the phone answered', async () => {
    const openLocalPreview = vi.fn(async () => ({ kind: 'unsupported' as const, reason: 'ios-version' as const }));
    expect(await runOpenOnDevice({ url: 'http://localhost:5173/a' }, context({ machineLabel: 'workstation', openLocalPreview }), async () => true)).toBe(
      'Open on this device needs iOS 17 or later.',
    );
    expect(openLocalPreview).toHaveBeenCalledWith({ url: 'http://localhost:5173/a' });
    expect(await runOpenOnDevice({ url: 'http://localhost:5173/' }, context(), async () => null)).toBeNull();
  });
});

describe('without URL.parse (iOS WebKit before 18)', () => {
  it('still decides, names a *.localhost host, and turns a thrown error into a message', async () => {
    const original = Object.getOwnPropertyDescriptor(URL, 'parse');
    Object.defineProperty(URL, 'parse', { value: undefined, configurable: true });
    try {
      expect(openOnDevice({ url: 'http://localhost:5173/' }, context())).toEqual({ kind: 'open' });
      expect(openOnDevice({ url: 'http://app.localhost:8080/' }, context())).toEqual({
        kind: 'message',
        text: 'Open on this device opens localhost:<port> addresses only, not app.localhost. Use Open in Overdeck browser.',
      });
      const failing: PhoneCapabilities = { machineLabel: 'workstation', openLocalPreview: vi.fn(async () => Promise.reject(new Error('bridge gone'))) };
      expect(await runOpenOnDevice({ url: 'http://localhost:5173/' }, context(failing), async () => true)).toBe('Open on this device failed: bridge gone');
    } finally {
      if (original) Object.defineProperty(URL, 'parse', original);
    }
  });
});

