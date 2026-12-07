import { afterEach, describe, expect, it, vi } from 'vitest';

import { FULL_PAGE_TIMEOUT_MS, MAX_FULL_PAGE_EDGE_PX, MAX_FULL_PAGE_PIXELS, captureFullPage, planFullPageClip } from '../agent-full-page.js';

// PAN-6043 WI-13 (D-15): one capture beyond the viewport within Orca's full-page limits.

afterEach(() => {
  vi.useRealTimers();
});

const imageOf = (clip: ReturnType<typeof planFullPageClip>) => ({ width: clip.width * clip.scale * 2, height: clip.height * clip.scale * 2 });

describe('planFullPageClip', () => {
  it('keeps a 1280 × 20 000 page within the edge and pixel limits', () => {
    const clip = planFullPageClip(1280, 20_000);
    const image = imageOf(clip);
    expect(clip).toMatchObject({ x: 0, y: 0, width: 1280, height: 20_000 });
    expect(image.width).toBeLessThanOrEqual(MAX_FULL_PAGE_EDGE_PX);
    expect(image.height).toBeLessThanOrEqual(MAX_FULL_PAGE_EDGE_PX + 1e-6);
    expect(image.width * image.height).toBeLessThanOrEqual(MAX_FULL_PAGE_PIXELS + 1);
  });

  it('never enlarges a small page beyond the agent screenshot width', () => {
    expect(planFullPageClip(320, 400).scale).toBe(1);
    expect(imageOf(planFullPageClip(1280, 900)).width).toBeLessThanOrEqual(1280);
  });
});

describe('captureFullPage', () => {
  it('measures the page and sends one capture beyond the viewport', async () => {
    const sent: Array<{ method: string; params?: unknown }> = [];
    const cdp = {
      send: vi.fn(async (method: string, params?: unknown) => {
        sent.push({ method, params });
        if (method === 'Page.getLayoutMetrics') return { cssContentSize: { width: 1280, height: 3000 }, contentSize: { width: 2560, height: 6000 } };
        return { data: 'aW1n' };
      }),
    };
    await expect(captureFullPage(cdp as never, { format: 'jpeg', quality: 80 })).resolves.toBe('aW1n');
    expect(sent[1]).toEqual({
      method: 'Page.captureScreenshot',
      params: { format: 'jpeg', quality: 80, captureBeyondViewport: true, clip: planFullPageClip(1280, 3000) },
    });
  });

  it('answers browser_timeout after 45 s', async () => {
    vi.useFakeTimers();
    const cdp = { send: vi.fn(() => new Promise(() => undefined)) };
    const capture = expect(captureFullPage(cdp as never, { format: 'png' })).rejects.toMatchObject({ code: 'browser_timeout' });
    await vi.advanceTimersByTimeAsync(FULL_PAGE_TIMEOUT_MS);
    await capture;
  });
});
