import { browserPasskeyPlatformLine } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { passkeyPlatformOf } from '../tab-passkeys.js';

// PAN-6050 WI-20 (D-15): passkeys on native desktop tabs.

describe('passkeyPlatformOf', () => {
  it('skips the capability patch on a darwin native tab with Touch ID and says so (ac3)', () => {
    const platform = passkeyPlatformOf({ render: 'desktop' }, 'darwin', true);
    expect(platform).toEqual({ supportsSystemPasskeys: true, desktop: { touchId: true } });
    expect(browserPasskeyPlatformLine('darwin', platform.desktop)).toBe('Touch ID is available in this desktop tab.');
  });

  it('gives each case its D-15 line (ac4)', () => {
    const darwinUnsigned = passkeyPlatformOf({ render: 'desktop' }, 'darwin', false);
    expect(darwinUnsigned.supportsSystemPasskeys).toBe(false);
    expect(browserPasskeyPlatformLine('darwin', darwinUnsigned.desktop)).toBe(
      'Touch ID passkeys need a signed desktop build; open the page in your system browser.',
    );
    const windows = passkeyPlatformOf({ render: 'desktop' }, 'win32', false);
    expect(windows.supportsSystemPasskeys).toBe(true);
    expect(browserPasskeyPlatformLine('win32', windows.desktop)).toBe('Use Windows Hello or a security key.');
    const linux = passkeyPlatformOf({ render: 'server' }, 'linux', true);
    expect(linux).toEqual({ supportsSystemPasskeys: false, desktop: undefined });
    expect(browserPasskeyPlatformLine('linux', linux.desktop)).toBe('Passkeys on this machine work with USB security keys only.');
  });

  it('leaves a streamed darwin tab as P10 had it', () => {
    const streamed = passkeyPlatformOf({ render: 'server' }, 'darwin', true);
    expect(streamed).toEqual({ supportsSystemPasskeys: false, desktop: undefined });
    expect(browserPasskeyPlatformLine('darwin', streamed.desktop)).toBe('Touch ID passkeys open in your system browser.');
  });
});
