import { describe, expect, it, vi } from 'vitest';

import { storeAgentMedia } from '../agent-media.js';
import { applyAppearance, applyZoom, appearanceOf, normalizeZoomPercent, siteKey } from '../site-display.js';

// PAN-6044 WI-9: site key, zoom presets, applyZoom and applyAppearance (§5.8).

const fakeTab = () => {
  const sent: Array<{ method: string; params?: unknown }> = [];
  const setViewportSize = vi.fn(async () => {});
  return {
    sent,
    setViewportSize,
    tab: {
      zoomFactor: 1,
      page: { viewportSize: () => ({ width: 1280, height: 800 }), setViewportSize },
      cdp: {
        send: async (method: string, params?: unknown) => {
          sent.push({ method, params });
          return {};
        },
      },
    },
  };
};

describe('siteKey', () => {
  it('keeps a non-default port and drops a default one', () => {
    expect(siteKey('http://localhost:6006/x')).toBe('localhost:6006');
    expect(siteKey('http://localhost:5173/')).toBe('localhost:5173');
    expect(siteKey('https://a.test:443/')).toBe('a.test');
    expect(siteKey('https://A.Test/path?q=1')).toBe('a.test');
  });

  it('has no site for non-http URLs and garbage', () => {
    expect(siteKey('file:///x')).toBeNull();
    expect(siteKey('about:blank')).toBeNull();
    expect(siteKey('not a url')).toBeNull();
  });
});

describe('normalizeZoomPercent', () => {
  it('snaps to the nearest preset', () => {
    expect(normalizeZoomPercent(105)).toBe(110);
    expect(normalizeZoomPercent(0)).toBe(25);
    expect(normalizeZoomPercent(-10)).toBe(25);
    expect(normalizeZoomPercent(125)).toBe(125);
    expect(normalizeZoomPercent(9_999)).toBe(500);
    expect(normalizeZoomPercent(Number.NaN)).toBe(100);
  });
});

describe('applyZoom', () => {
  it('at 125 % overrides the device metrics with DSF 2.5 and the divided size', async () => {
    const { tab, sent, setViewportSize } = fakeTab();
    await applyZoom(tab as never, 125);
    expect(tab.zoomFactor).toBe(1.25);
    expect(sent).toEqual([
      { method: 'Emulation.setDeviceMetricsOverride', params: { width: 1024, height: 640, deviceScaleFactor: 2.5, mobile: false } },
    ]);
    expect(setViewportSize).not.toHaveBeenCalled();
  });

  it('at 100 % restores the viewport with setViewportSize', async () => {
    const { tab, sent, setViewportSize } = fakeTab();
    tab.zoomFactor = 1.5;
    await applyZoom(tab as never, 100);
    expect(tab.zoomFactor).toBe(1);
    expect(setViewportSize).toHaveBeenCalledExactlyOnceWith({ width: 1280, height: 800 });
    expect(sent).toEqual([]);
  });
});

describe('applyAppearance', () => {
  it('sets prefers-color-scheme, and an empty value for system', async () => {
    const { tab, sent } = fakeTab();
    await applyAppearance(tab as never, 'dark');
    await applyAppearance(tab as never, 'system');
    await applyAppearance(tab as never, null);
    expect(sent.map((call) => call.params)).toEqual([
      { media: '', features: [{ name: 'prefers-color-scheme', value: 'dark' }] },
      { media: '', features: [{ name: 'prefers-color-scheme', value: '' }] },
      { media: '', features: [{ name: 'prefers-color-scheme', value: '' }] },
    ]);
  });

  it('carries the agent media on the same call and remembers the appearance (PAN-6043 D-7)', async () => {
    const { tab, sent } = fakeTab();
    expect(appearanceOf(tab)).toBeNull();
    storeAgentMedia(tab, { reducedMotion: 'reduce', type: 'print' });
    await applyAppearance(tab as never, 'dark');
    expect(sent.at(-1)!.params).toEqual({
      media: 'print',
      features: [
        { name: 'prefers-color-scheme', value: 'dark' },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ],
    });
    expect(appearanceOf(tab)).toBe('dark');
  });
});
