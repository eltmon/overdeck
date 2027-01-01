/** PAN-8411: the request that asks a running dashboard to tell its pages about a planned restart. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { announceDashboardRestart } from '../../../src/lib/dashboard-restart-notice.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('announceDashboardRestart', () => {
  it('posts to the restart notice route on the API port', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);

    await announceDashboardRestart(3011);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:3011/api/system/restart-notice', expect.objectContaining({ method: 'POST' }));
  });

  it('resolves when the server is older and answers 404', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }));

    await expect(announceDashboardRestart(3011)).resolves.toBeUndefined();
  });

  it('resolves when the connection is refused', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    await expect(announceDashboardRestart(3011)).resolves.toBeUndefined();
  });

  it('gives up after 1,000 ms when the server does not answer', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })));
    let settled = false;

    const announced = announceDashboardRestart(3011).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await announced;
    expect(settled).toBe(true);
  });
});
