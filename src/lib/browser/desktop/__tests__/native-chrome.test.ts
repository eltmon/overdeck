import type { DesktopBrowserCommand } from '@overdeck/contracts';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { hostHarness, settle, stopServerBrowser } from '../../__tests__/browser-host-fakes.js';
import { applyZoom } from '../../site-display.js';
import { setTabMuted } from '../../tab-audio.js';
import { applyViewportSize } from '../../tab-viewport.js';
import { setNativeChromePort } from '../native-chrome.js';
import { desktopPages, fakeDesktop } from './desktop-fakes.js';

// PAN-6050 WI-12 (D-12): a native tab's zoom, viewport and sound act on its desktop guest.

afterEach(async () => {
  setNativeChromePort(null);
  await stopServerBrowser();
});

function nativeTab() {
  const sent: DesktopBrowserCommand[] = [];
  setNativeChromePort((command) => void sent.push(command));
  const cdp = { send: vi.fn(async () => ({})) };
  const page = { viewportSize: () => ({ width: 1280, height: 800 }), setViewportSize: vi.fn(async () => undefined) };
  const tab = {
    tabId: 'tab-1',
    render: 'desktop' as const,
    page,
    cdp,
    zoomFactor: 1,
    viewerSet: new Set(),
    closing: false,
    control: { controller: null },
    chrome: { viewportSetting: { _tag: 'Fill' } as const, muted: false },
  };
  return { tab, sent, cdp, page };
}

describe('native chrome (D-12)', () => {
  it('zooms the guest to 150 % with no Emulation call (ac1)', async () => {
    const { tab, sent, cdp } = nativeTab();
    await applyZoom(tab as never, 150);
    expect(sent).toEqual([{ type: 'zoom', tabId: 'tab-1', factor: 1.5 }]);
    expect(cdp.send).not.toHaveBeenCalled();
    expect(tab.zoomFactor).toBe(1.5);
  });

  it('sizes the guest for the iPhone 12 Pro preset and fills the slot under Fill (ac2)', async () => {
    const { tab, sent, cdp, page } = nativeTab();
    const preset = { ...tab, chrome: { ...tab.chrome, viewportSetting: { _tag: 'Preset', presetId: 'iphone-12-pro', orientation: 'portrait' } } };
    await applyViewportSize(preset as never, { width: 390, height: 844 });
    expect(sent.at(-1)).toEqual({ type: 'viewerSize', tabId: 'tab-1', size: { width: 390, height: 844 } });
    await applyViewportSize(tab as never, { width: 800, height: 600 });
    expect(sent.at(-1)).toEqual({ type: 'viewerSize', tabId: 'tab-1', size: null });
    expect(page.setViewportSize).not.toHaveBeenCalled();
    expect(cdp.send).not.toHaveBeenCalled();
  });

  it('mutes the guest along with the page (ac3)', async () => {
    const { tab, sent } = nativeTab();
    await setTabMuted(tab as never, true).catch(() => undefined);
    expect(sent).toContainEqual({ type: 'audio', tabId: 'tab-1', muted: true });
  });

  it('leaves a streamed tab to emulation', async () => {
    const { tab, sent, cdp } = nativeTab();
    await applyZoom({ ...tab, render: 'server' } as never, 150);
    expect(sent).toEqual([]);
    expect(cdp.send).toHaveBeenCalledWith('Emulation.setDeviceMetricsOverride', expect.objectContaining({ width: 853 }));
  });

  it('updates the snapshot when the guest starts playing sound (ac4)', async () => {
    const desktop = fakeDesktop();
    const pages = desktopPages();
    const h = hostHarness({ deps: { desktopChannel: desktop.channel, connectDesktopPage: pages.connect as never } });
    const host = await h.host();
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' } }));
    await settle();
    desktop.emit({ type: 'audible', tabId: tab.tabId, audible: true });
    await settle();
    expect((await Effect.runPromise(host.getTab(tab.tabId))).audible).toBe(true);
  });
});
