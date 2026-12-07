/**
 * MobileBrowserMenu — the phone tab viewer's More menu (PAN-6051 D-7, FR-2, WI-10): Desktop site,
 * Copy link, Open in system browser, Take or Release control and Close tab. Later items add
 * Picture in picture, Float (WI-11) and Open on this device (WI-18) through `extra`. An action
 * that cannot run says why in the sheet (NFR-3), never a silent no-op: the phone's system browser
 * cannot reach the machine's `localhost`, so a loopback page points to Open on this device.
 */
import type { ReactNode } from 'react';
import { useState } from 'react';

import type { BrowserStreamControl } from '../../../lib/browserStream';
import { machineLabelOf, openExternalUrl, usePhoneCapabilities } from '../phoneCapabilities';
import { PICTURE_IN_PICTURE_UNAVAILABLE } from '../../Stage/panes/browser/browserPictureInPicture';
import { isLoopbackUrl } from './loopbackUrl';
import { MobileSheet, SheetItem } from './MobileSheet';
import { closeBrowserTab } from './mobileBrowserApi';

export interface MobileBrowserMenuProps {
  readonly tabId: string;
  /** The page's URL, or '' for a new tab. */
  readonly url: string;
  readonly control: BrowserStreamControl | null;
  readonly desktopSite: boolean;
  readonly onDesktopSite: (on: boolean) => void;
  readonly onTakeControl: () => void;
  readonly onReleaseControl: () => void;
  /** The tab was closed: leave the viewer. */
  readonly onTabClosed: () => void;
  readonly onClose: () => void;
  /** Picture in picture of the stream canvas (D-8); rejects where the WebView has no element PiP. */
  readonly onPictureInPicture?: () => Promise<void>;
  /** Floats the tab in the mini player and leaves the viewer (D-8). */
  readonly onFloat?: () => void;
  /** More items (Open on this device, WI-18). */
  readonly extra?: ReactNode;
}

export function MobileBrowserMenu(props: MobileBrowserMenuProps) {
  const { tabId, url, control, desktopSite, onClose } = props;
  const capabilities = usePhoneCapabilities();
  const [message, setMessage] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const controlling = control?.controller === 'you';

  const copyLink = () => {
    if (!url) return setMessage('This tab has no page yet.');
    void navigator.clipboard.writeText(url).then(
      () => setMessage('Link copied.'),
      () => setMessage('The phone did not allow copying.'),
    );
  };
  const openInSystemBrowser = () => {
    if (!url) return setMessage('This tab has no page yet.');
    if (isLoopbackUrl(url)) {
      return setMessage(`Your phone's browser cannot reach ${machineLabelOf(capabilities)}'s localhost. Use Open on this device.`);
    }
    openExternalUrl(capabilities, url);
    onClose();
  };
  const closeTab = () => {
    setClosing(true);
    closeBrowserTab(tabId).then(
      () => {
        onClose();
        props.onTabClosed();
      },
      (error: unknown) => {
        setClosing(false);
        setMessage(error instanceof Error ? error.message : 'The tab did not close.');
      },
    );
  };

  return (
    <MobileSheet title="More" onClose={onClose}>
      <div role="menu" aria-label="Browser tab" className="flex flex-col">
        <SheetItem
          label="Desktop site"
          detail={controlling ? 'Sizes the page 1280 px wide while you control the tab.' : 'Applies while you control the tab.'}
          checked={desktopSite}
          onClick={() => props.onDesktopSite(!desktopSite)}
        />
        <SheetItem label="Copy link" onClick={copyLink} />
        <SheetItem label="Open in system browser" onClick={openInSystemBrowser} />
        {props.onPictureInPicture && (
          <SheetItem
            label="Picture in picture"
            onClick={() => {
              const start = props.onPictureInPicture!;
              start().then(onClose, () => setMessage(PICTURE_IN_PICTURE_UNAVAILABLE));
            }}
          />
        )}
        {props.onFloat && (
          <SheetItem
            label="Float"
            onClick={() => {
              onClose();
              props.onFloat!();
            }}
          />
        )}
        {props.extra}
        {control?.canOperate &&
          (controlling ? (
            <SheetItem label="Release control" onClick={() => (props.onReleaseControl(), onClose())} />
          ) : (
            <SheetItem label="Take control" onClick={() => (props.onTakeControl(), onClose())} />
          ))}
        <SheetItem label="Close tab" disabled={closing} onClick={closeTab} />
      </div>
      {message && (
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
      )}
    </MobileSheet>
  );
}
