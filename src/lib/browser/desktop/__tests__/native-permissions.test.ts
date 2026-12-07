import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { hostHarness, memorySitePermissions, settle, stopServerBrowser } from '../../__tests__/browser-host-fakes.js';
import { setSessionDecision, clearAllSessionDecisions } from '../../site-permissions.js';
import { nativePermissionAllowed } from '../desktop-tabs.js';
import { desktopPages, fakeDesktop } from './desktop-fakes.js';

// PAN-6050 review (D-10): the server answers a native tab's permissionRequest from P8's site
// permissions, at once, so an allowed camera works and a blocked one fails without a 30 s wait.

afterEach(async () => {
  clearAllSessionDecisions();
  await stopServerBrowser();
});

describe('native permission requests (D-10)', () => {
  it('answers permissionDecision from the stored decision', async () => {
    const desktop = fakeDesktop();
    const sites = memorySitePermissions();
    const h = hostHarness({ deps: { desktopChannel: desktop.channel, connectDesktopPage: desktopPages().connect as never, sitePermissions: sites } });
    const host = await h.host();
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' } }));
    await settle();
    expect(tab.render).toBe('desktop');
    await sites.setPermission(tab.profileId, 'https://meet.example', 'camera', 'allow');
    await sites.setPermission(tab.profileId, 'https://meet.example', 'microphone', 'block');
    const decisions = () => desktop.commands.filter((command) => command.type === 'permissionDecision');

    desktop.emit({ type: 'permissionRequest', tabId: tab.tabId, requestId: 'p1', origin: 'https://meet.example', permission: 'camera' });
    desktop.emit({ type: 'permissionRequest', tabId: tab.tabId, requestId: 'p2', origin: 'https://meet.example', permission: 'microphone' });
    desktop.emit({ type: 'permissionRequest', tabId: tab.tabId, requestId: 'p3', origin: 'https://meet.example', permission: 'midi' });
    desktop.emit({ type: 'permissionRequest', tabId: 'no-such-tab', requestId: 'p4', origin: 'https://meet.example', permission: 'camera' });
    await settle();
    expect(decisions()).toEqual(
      expect.arrayContaining([
        { type: 'permissionDecision', requestId: 'p1', allow: true },
        { type: 'permissionDecision', requestId: 'p2', allow: false },
        { type: 'permissionDecision', requestId: 'p3', allow: false },
        { type: 'permissionDecision', requestId: 'p4', allow: false },
      ]),
    );
  });

  it('reads a session decision before the stored one, and denies what P8 does not manage', async () => {
    const sites = memorySitePermissions();
    await sites.setPermission('default', 'https://a.example', 'clipboard-read', 'block');
    setSessionDecision('default', 'https://a.example', 'clipboard-read', 'allow');
    expect(await nativePermissionAllowed('default', 'https://a.example', 'clipboard-read', sites)).toBe(true);
    expect(await nativePermissionAllowed('default', 'https://a.example', 'geolocation', sites)).toBe(false);
    expect(await nativePermissionAllowed('default', 'https://a.example', 'idle-detection', sites)).toBe(false);
    expect(await nativePermissionAllowed('default', 'https://a.example', 'camera', undefined)).toBe(false);
  });
});
