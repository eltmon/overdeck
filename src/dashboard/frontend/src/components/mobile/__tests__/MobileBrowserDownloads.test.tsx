import type { BrowserDownloadItem } from '@overdeck/contracts';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MobileBrowserDownloads, SHARE_MAX_BYTES } from '../browser/MobileBrowserDownloads';
import { PhoneCapabilitiesContext, type PhoneCapabilities } from '../phoneCapabilities';

// PAN-6051 WI-12 (D-14): sharing a finished download from the phone.

const ITEM: BrowserDownloadItem = {
  id: 'd1',
  fileName: 'report.pdf',
  url: 'https://example.com/report.pdf',
  state: 'completed',
  sizeBytes: 4,
  startedAt: '2026-12-07T10:00:00.000Z',
  completedAt: '2026-12-07T10:00:01.000Z',
  error: null,
};

function renderRow(capabilities: PhoneCapabilities | null) {
  const fetchMock = vi.fn(async () => new Response(new Blob(['%PDF'], { type: 'application/pdf' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  render(
    <PhoneCapabilitiesContext.Provider value={capabilities}>
      <MobileBrowserDownloads tabId="t1" items={[ITEM]} />
    </PhoneCapabilitiesContext.Provider>,
  );
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MobileBrowserDownloads', () => {
  it("hands the fetched file to the app's share sheet", async () => {
    const shareFile = vi.fn().mockResolvedValue(undefined);
    const fetchMock = renderRow({ machineLabel: 'workstation', shareFile });
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    await waitFor(() => expect(shareFile).toHaveBeenCalledTimes(1));
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe('/api/browser/tabs/t1/downloads/d1');
    const input = shareFile.mock.calls[0]![0] as { name: string; mime: string; data: Blob };
    expect(input.name).toBe('report.pdf');
    expect(input.mime).toBe('application/pdf');
    expect(await input.data.text()).toBe('%PDF');
  });

  it('uses the Web Share API without the app', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });
    renderRow(null);
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    const files = (share.mock.calls[0]![0] as { files: File[] }).files;
    expect(files[0]?.name).toBe('report.pdf');
  });

  it('refuses to share a file over the size cap, with a message', () => {
    const shareFile = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(
      <PhoneCapabilitiesContext.Provider value={{ machineLabel: 'workstation', shareFile }}>
        <MobileBrowserDownloads tabId="t1" items={[{ ...ITEM, sizeBytes: SHARE_MAX_BYTES + 1 }]} />
      </PhoneCapabilitiesContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(screen.getByText('This file is larger than 100 MB, too large to share from the phone.')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(shareFile).not.toHaveBeenCalled();
  });
});

