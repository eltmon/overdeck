/**
 * Transcript links on the phone (PAN-6051 D-10, D-4 (4), WI-14). Inside `MobileApp`:
 *
 * - a tap on a loopback `http(s)` link (`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`,
 *   `0.0.0.0`) opens or reuses the conversation's tab for that URL and shows it full screen: the
 *   phone's own browser cannot reach the machine's `localhost`;
 * - a tap on any other link keeps today's behaviour (the system browser);
 * - a long press (500 ms) on any `http(s)` link opens an action sheet: Open in Overdeck browser,
 *   Open on this device (loopback links only, D-11), Open in system browser and Copy link.
 *
 * A link with no conversation (outside a transcript) opens a floating tab.
 */
import type { BrowserTabOwner } from '@overdeck/contracts';
import { useState, type ReactNode } from 'react';

import { mobileBrowserPath, navigateMobilePath } from '../mobileNavigation';
import { machineLabelOf, openExternalUrl, usePhoneCapabilities } from '../phoneCapabilities';
import { listPhoneTabs, openBrowserTab, tabUrl } from './mobileBrowserApi';
import { MobileBrowserLinkContext, type MobileBrowserLinkActions } from './mobileLinkContext';
import { MobileSheet, SheetItem } from './MobileSheet';
import { isLoopbackUrl } from './loopbackUrl';
import { runOpenOnDevice } from './openOnDevice';
import { parseUrl } from '../../../lib/parseUrl';

export { isLoopbackUrl } from './loopbackUrl';

const sameUrl = (a: string, b: string) => (parseUrl(a)?.href ?? a) === (parseUrl(b)?.href ?? b);

/** The owner's open tab at `url`, else a new one; then its viewer. */
export async function openLinkInPhoneBrowser(url: string, conversationName: string | null): Promise<void> {
  const owner: BrowserTabOwner = conversationName ? { kind: 'conversation', name: conversationName } : { kind: 'floating' };
  const existing = owner.kind === 'conversation' ? (await listPhoneTabs(owner).catch(() => [])).find((tab) => sameUrl(tabUrl(tab), url)) : undefined;
  const tab = existing ?? (await openBrowserTab({ owner, url }));
  navigateMobilePath(mobileBrowserPath(tab.tabId));
}

export function MobileBrowserLinkProvider({ children }: { children: ReactNode }) {
  const capabilities = usePhoneCapabilities();
  const [sheet, setSheet] = useState<{ url: string; conversationName: string | null } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const open = (url: string, conversationName: string | null) => {
    openLinkInPhoneBrowser(url, conversationName).catch((error: unknown) => {
      setMessage(error instanceof Error ? error.message : 'The tab did not open.');
      setSheet({ url, conversationName });
    });
  };
  const actions: MobileBrowserLinkActions = {
    openInBrowser: open,
    showActions: (url, conversationName) => {
      setMessage(null);
      setSheet({ url, conversationName });
    },
  };
  const close = () => setSheet(null);
  return (
    <MobileBrowserLinkContext.Provider value={actions}>
      {children}
      {sheet && (
        <MobileSheet title="Link" onClose={close}>
          <p className="break-all font-mono-ui text-xs text-muted-foreground">{sheet.url}</p>
          <div role="menu" aria-label="Link actions" className="flex flex-col">
            <SheetItem
              label="Open in Overdeck browser"
              onClick={() => {
                close();
                open(sheet.url, sheet.conversationName);
              }}
            />
            {isLoopbackUrl(sheet.url) && (
              <SheetItem
                label="Open on this device"
                onClick={() => {
                  void runOpenOnDevice({ url: sheet.url }, { capabilities, machineLabel: machineLabelOf(capabilities) }).then((text) =>
                    text === null ? close() : setMessage(text),
                  );
                }}
              />
            )}
            <SheetItem
              label="Open in system browser"
              onClick={() => {
                close();
                openExternalUrl(capabilities, sheet.url);
              }}
            />
            <SheetItem
              label="Copy link"
              onClick={() => {
                void navigator.clipboard?.writeText(sheet.url).then(
                  () => setMessage('Link copied.'),
                  () => setMessage('The phone did not allow copying.'),
                );
              }}
            />
          </div>
          {message && (
            <p role="status" className="text-xs text-muted-foreground">
              {message}
            </p>
          )}
        </MobileSheet>
      )}
    </MobileBrowserLinkContext.Provider>
  );
}
