import { afterEach, describe, expect, it, vi } from 'vitest';

import { inactiveDesignState } from '../design/design-session.js';
import {
  CAPTURE_RETRY_MS,
  captureViewport,
  cropSelection,
  DesignScreenshotError,
  pngSize,
  selectionCropRect,
  SCREENSHOT_MAX_BYTES,
} from '../design/screenshot.js';
import type { ServerTab } from '../host-types.js';
import { FakeCdp } from './browser-host-fakes.js';

// PAN-6040 (WI-14): Design Mode's host screenshots.

/** A PNG-shaped buffer: signature, IHDR length and type, width, height, then padding. */
function png(width: number, height: number, bytes = 64): Buffer {
  const buffer = Buffer.alloc(Math.max(bytes, 24));
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

function fakeTab(union: unknown, captures: Array<Buffer | Error>) {
  const cdp = new FakeCdp();
  const overlayCalls: string[] = [];
  const queue = [...captures];
  let next: Buffer = png(1, 1);
  // A failing capture rejects in `hold`; a successful one answers through `reply`.
  cdp.hold = (method) => {
    if (method !== 'Page.captureScreenshot') return undefined;
    const item = queue.shift();
    if (item instanceof Error) return Promise.reject(item);
    if (item) next = item;
    return undefined;
  };
  cdp.reply = (method, params) => {
    const expression = (params as { expression?: string } | undefined)?.expression ?? '';
    if (method === 'Runtime.evaluate') {
      overlayCalls.push(expression.replace('globalThis.__overdeckDesignOverlay.', ''));
      return { result: { value: expression.includes('.unionRect(') ? union : undefined } };
    }
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800, pageX: 0, pageY: 600 } };
    }
    if (method === 'Page.captureScreenshot') return { data: next.toString('base64') };
    return undefined;
  };
  const tab = {
    cdp,
    design: {
      active: true,
      tool: 'select',
      theme: { ring: '#000', ringForeground: '#fff', labelFont: 'monospace' },
      contextId: 7,
      state: inactiveDesignState({ active: true }),
      graceTimer: null,
    },
  } as unknown as ServerTab;
  const captureCalls = () => cdp.sent.filter((entry) => entry.method === 'Page.captureScreenshot').map((entry) => entry.params as Record<string, unknown>);
  return { tab, overlayCalls, captureCalls };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('selectionCropRect', () => {
  it('pads by 20 px and clamps to the viewport', () => {
    expect(selectionCropRect({ x: 100, y: 100, width: 50, height: 20 }, { width: 1280, height: 800 })).toEqual({ x: 80, y: 80, width: 90, height: 60 });
    expect(selectionCropRect({ x: 10, y: 790, width: 50, height: 40 }, { width: 1280, height: 800 })).toEqual({ x: 0, y: 770, width: 80, height: 30 });
  });

  it('answers null for a union outside the viewport', () => {
    expect(selectionCropRect({ x: 10, y: -500, width: 50, height: 200 }, { width: 1280, height: 800 })).toBeNull();
    expect(selectionCropRect({ x: 1300, y: 10, width: 50, height: 20 }, { width: 1280, height: 800 })).toBeNull();
  });
});

describe('cropSelection', () => {
  it('crops the padded union in document coordinates with only the hover hidden', async () => {
    const { tab, overlayCalls, captureCalls } = fakeTab({ x: 100, y: 100, width: 50, height: 20 }, [png(90, 60)]);
    const shot = await cropSelection(tab, ['el_1']);
    expect(shot).toMatchObject({ width: 90, height: 60 });
    expect(captureCalls()).toEqual([{ format: 'png', clip: { x: 80, y: 680, width: 90, height: 60, scale: 1 } }]);
    expect(overlayCalls).toEqual(['unionRect(["el_1"],[])', 'prepareCapture("note")', 'endCapture()']);
  });

  it('returns null for a union at y = −500..−300 without capturing', async () => {
    const { tab, captureCalls } = fakeTab({ x: 10, y: -500, width: 50, height: 200 }, []);
    expect(await cropSelection(tab, ['el_1'])).toBeNull();
    expect(captureCalls()).toEqual([]);
  });

  it('retries a failed capture three times, 1000 ms apart', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { tab, captureCalls } = fakeTab({ x: 100, y: 100, width: 50, height: 20 }, [new Error('busy'), new Error('busy'), png(90, 60)]);
    const cropping = cropSelection(tab, ['el_1']);
    await vi.advanceTimersByTimeAsync(0);
    expect(captureCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(CAPTURE_RETRY_MS - 1);
    expect(captureCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(captureCalls()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(CAPTURE_RETRY_MS);
    expect(captureCalls()).toHaveLength(3);
    expect(await cropping).toMatchObject({ width: 90, height: 60 });
  });

  it('retakes a 3 MiB capture at scale 0.85', async () => {
    const { tab, captureCalls } = fakeTab({ x: 100, y: 100, width: 50, height: 20 }, [png(90, 60, 3 * 1024 * 1024), png(77, 51)]);
    const shot = await cropSelection(tab, ['el_1']);
    expect(captureCalls().map((params) => (params.clip as { scale: number }).scale)).toEqual([1, 0.85]);
    expect(shot!.bytes).toBeLessThanOrEqual(SCREENSHOT_MAX_BYTES);
  });

  it('runs endCapture after a capture that keeps failing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { tab, overlayCalls } = fakeTab({ x: 100, y: 100, width: 50, height: 20 }, [new Error('gone'), new Error('gone'), new Error('gone')]);
    const cropping = cropSelection(tab, ['el_1']);
    const settled = expect(cropping).rejects.toBeInstanceOf(DesignScreenshotError);
    await vi.advanceTimersByTimeAsync(CAPTURE_RETRY_MS * 3);
    await settled;
    expect(overlayCalls.at(-1)).toBe('endCapture()');
  });
});

describe('captureViewport', () => {
  it('hides every overlay mark and captures the whole viewport', async () => {
    const { tab, overlayCalls, captureCalls } = fakeTab(null, [png(1280, 800)]);
    expect(await captureViewport(tab)).toMatchObject({ width: 1280, height: 800 });
    expect(captureCalls()).toEqual([{ format: 'png' }]);
    expect(overlayCalls).toEqual(['prepareCapture("clean")', 'endCapture()']);
  });
});

describe('pngSize', () => {
  it('reads the IHDR width and height', () => {
    expect(pngSize(png(320, 200))).toEqual({ width: 320, height: 200 });
  });
});
