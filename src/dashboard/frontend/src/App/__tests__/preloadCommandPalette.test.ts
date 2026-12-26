/**
 * PAN-7374 FR-5: the palette's code is fetched when the browser is idle, and a
 * browser without `requestIdleCallback` (Safari) is left alone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { preloadCommandPalette } from '../LazyHosts';

const palette = vi.hoisted(() => ({ loaded: vi.fn() }));
vi.mock('../../components/CommandPalette', () => {
  palette.loaded();
  return { CommandPalette: () => null };
});

afterEach(() => vi.unstubAllGlobals());

describe('preloadCommandPalette', () => {
  it('does nothing without requestIdleCallback', () => {
    vi.stubGlobal('requestIdleCallback', undefined);

    expect(() => preloadCommandPalette()()).not.toThrow();
    expect(palette.loaded).not.toHaveBeenCalled();
  });

  it('loads the palette code when the browser is idle, and can be cancelled', async () => {
    const request = vi.fn((_task: () => void, _options?: { timeout: number }) => 7);
    const cancel = vi.fn();
    vi.stubGlobal('requestIdleCallback', request);
    vi.stubGlobal('cancelIdleCallback', cancel);

    const stop = preloadCommandPalette();
    expect(request).toHaveBeenCalledWith(expect.any(Function), { timeout: 10_000 });
    expect(palette.loaded).not.toHaveBeenCalled();

    request.mock.calls[0]![0]();
    await vi.waitFor(() => expect(palette.loaded).toHaveBeenCalledTimes(1));
    stop();
    expect(cancel).toHaveBeenCalledWith(7);
  });
});
