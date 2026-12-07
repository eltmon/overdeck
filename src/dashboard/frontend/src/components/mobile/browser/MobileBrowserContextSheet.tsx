/**
 * The phone's page context menu (PAN-6051 D-5, FR-3): a long press sends a right click, and the
 * tab answers with its `contextMenu` output (the right click the page did not handle). The phone
 * shows it as a bottom sheet with the desktop menu's sections that make sense on a phone: editing
 * (Paste, Cut, Copy, Select all, Undo), selected text, a link, an image, then Back, Forward,
 * Reload and Copy page URL. Copies go to the phone's clipboard directly.
 */
import type { BrowserStreamInput, BrowserViewerOutput } from '@overdeck/contracts';
import { BROWSER_CLIPBOARD_MAX_TEXT } from '@overdeck/contracts';
import { useState } from 'react';

import { MobileSheet, SheetItem } from './MobileSheet';

export type ContextMenuOffer = Omit<Extract<BrowserViewerOutput, { type: 'contextMenu' }>, 'type'>;

export interface MobileBrowserContextSheetProps {
  readonly menu: ContextMenuOffer;
  /** The page's URL, for Copy page URL. */
  readonly pageUrl: string;
  readonly send: (input: BrowserStreamInput) => boolean;
  readonly onClose: () => void;
}

export function MobileBrowserContextSheet({ menu, pageUrl, send, onClose }: MobileBrowserContextSheetProps) {
  const [message, setMessage] = useState<string | null>(null);
  const run = (input: BrowserStreamInput) => {
    send(input);
    onClose();
  };
  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => onClose(),
      () => setMessage('The phone did not allow copying.'),
    );
  };
  const paste = () => {
    void navigator.clipboard?.readText().then(
      (text) => run({ type: 'paste', text: text.slice(0, BROWSER_CLIPBOARD_MAX_TEXT) }),
      () => setMessage('The phone did not allow reading the clipboard.'),
    );
  };
  return (
    <MobileSheet title={menu.linkUrl ?? menu.imageUrl ?? 'Page'} onClose={onClose}>
      <div role="menu" aria-label="Page actions" className="flex flex-col">
        {menu.editable && (
          <>
            <SheetItem label="Paste" onClick={paste} />
            <SheetItem label="Cut" onClick={() => run({ type: 'editCommand', command: 'cut' })} />
            <SheetItem label="Copy" onClick={() => run({ type: 'editCommand', command: 'copy' })} />
            <SheetItem label="Select all" onClick={() => run({ type: 'editCommand', command: 'selectAll' })} />
            <SheetItem label="Undo" onClick={() => run({ type: 'editCommand', command: 'undo' })} />
          </>
        )}
        {!menu.editable && menu.selectionText && <SheetItem label="Copy text" onClick={() => copy(menu.selectionText)} />}
        {menu.linkUrl && (
          <>
            <SheetItem label="Open link" onClick={() => run({ type: 'navigate', url: menu.linkUrl! })} />
            <SheetItem label="Copy link address" onClick={() => copy(menu.linkUrl!)} />
          </>
        )}
        {menu.imageUrl && (
          <>
            <SheetItem label="Save image" detail="It appears in the download row; Share sends it on." onClick={() => run({ type: 'contextAction', menuId: menu.id, action: 'saveImage' })} />
            <SheetItem label="Copy image address" onClick={() => copy(menu.imageUrl!)} />
          </>
        )}
        <SheetItem label="Back" onClick={() => run({ type: 'history', delta: -1 })} />
        <SheetItem label="Forward" onClick={() => run({ type: 'history', delta: 1 })} />
        <SheetItem label="Reload" onClick={() => run({ type: 'reload' })} />
        {pageUrl && <SheetItem label="Copy page URL" onClick={() => copy(pageUrl)} />}
      </div>
      {message && (
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
      )}
    </MobileSheet>
  );
}
