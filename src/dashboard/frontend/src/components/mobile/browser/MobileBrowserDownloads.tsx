/**
 * Downloads on the phone (PAN-6051 D-14, FR-7, WI-12): the tab's latest download as a compact row
 * above the bar. A finished file can be shared: Share fetches it from
 * `GET /api/browser/tabs/:tabId/downloads/:downloadId` and hands the Blob to the phone app's share
 * sheet (`shareFile`). Without the app (the `/m` PWA) it uses the Web Share API when the browser
 * can share files, else it saves the file with an `<a download>`.
 */
import type { BrowserDownloadItem } from '@overdeck/contracts';
import { useState } from 'react';

import { browserDownloadPath } from '../../../lib/browserTabsApi';
import { usePhoneCapabilities, type PhoneCapabilities } from '../phoneCapabilities';

/** The largest download the phone reads into memory to share. */
export const SHARE_MAX_BYTES = 100 * 1024 * 1024;

const STATE_TEXT: Record<BrowserDownloadItem['state'], string> = {
  inProgress: 'Downloading…',
  completed: 'Downloaded',
  cancelled: 'Cancelled',
  failed: 'Failed',
};

/** Shares a fetched file the best way this phone can. */
export async function shareDownload(capabilities: PhoneCapabilities | null, name: string, data: Blob): Promise<void> {
  const mime = data.type || 'application/octet-stream';
  if (capabilities?.shareFile) return capabilities.shareFile({ name, mime, data });
  const file = new File([data], name, { type: mime });
  if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
    await navigator.share({ files: [file] });
    return;
  }
  const url = URL.createObjectURL(data);
  // Revoked later, whatever the click does: the browser may still be reading the file.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
}

export function MobileBrowserDownloads({ tabId, items }: { tabId: string; items: readonly BrowserDownloadItem[] }) {
  const capabilities = usePhoneCapabilities();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = [...items].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (!latest) return null;
  // A promise chain, not try/throw: the React Compiler skips components with either.
  const share = () => {
    // The file is read into the WebView's memory to share it; a very large one could exhaust it.
    if (latest.sizeBytes !== null && latest.sizeBytes > SHARE_MAX_BYTES) {
      setError(`This file is larger than ${SHARE_MAX_BYTES / (1024 * 1024)} MB, too large to share from the phone.`);
      return;
    }
    setBusy(true);
    setError(null);
    void fetch(browserDownloadPath(tabId, latest.id), { credentials: 'include' })
      .then((response) =>
        response.ok
          ? response.blob().then((blob) => shareDownload(capabilities, latest.fileName, blob))
          : Promise.reject(new Error(`The file could not be fetched (${response.status}).`)),
      )
      .catch((cause: unknown) => {
        // Closing the share sheet without choosing is not an error.
        if (!(cause instanceof DOMException && cause.name === 'AbortError')) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .then(() => setBusy(false));
  };
  return (
    <div data-component="mobile-browser-downloads" className="flex shrink-0 items-center gap-2 border-t border-border bg-card px-4 py-1">
      <span className="min-w-0 flex-1">
        <span className="block break-all text-sm text-foreground">{latest.fileName}</span>
        <span className="block text-xs text-muted-foreground">{error ?? latest.error ?? STATE_TEXT[latest.state]}</span>
      </span>
      {latest.state === 'completed' && (
        <button type="button" disabled={busy} onClick={share} className="min-h-touch shrink-0 rounded-md border border-border px-3 text-sm font-medium text-foreground">
          Share
        </button>
      )}
    </div>
  );
}
