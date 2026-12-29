/**
 * MobileBrowserFloat — the phone's mini player (PAN-6051 D-8, FR-6, WI-11): a 200 px wide stream
 * of the floating tab over every `/m` screen, with Open (back to the full-screen viewer) and
 * Close. Like the desktop's `BrowserFloatingPlayer`, it is a `BrowserStreamView` of the tab sized
 * to its box; a transparent layer over the canvas turns a tap into Open and a drag into a move,
 * so the float never sends page input. It hides while the same tab is open full screen.
 */
import { ExternalLink, X } from 'lucide-react';
import { useRef, useState } from 'react';

import { BrowserStreamView } from '../../Stage/panes/browser/BrowserStreamView';
import { PHONE_STREAM_QUALITY, phoneLinkLive } from './MobileBrowserTab';
import { useMobileBrowserFloat } from './mobileBrowserFloatStore';

export const FLOAT_WIDTH = 200;
const DRAG_SLOP_PX = 8;
const EDGE_PX = 8;

export interface MobileBrowserFloatProps {
  /** The tab shown full screen now, if any: the float hides while its own tab is open. */
  readonly openTabId: string | null;
  readonly onOpen: (tabId: string) => void;
}

export function MobileBrowserFloat({ openTabId, onOpen }: MobileBrowserFloatProps) {
  const tabId = useMobileBrowserFloat((state) => state.tabId);
  const close = useMobileBrowserFloat((state) => state.close);
  const [aspect, setAspect] = useState(16 / 10);
  const [position, setPosition] = useState({ right: 12, bottom: 96 });
  const drag = useRef<{ x: number; y: number; right: number; bottom: number; moved: boolean } | null>(null);
  if (tabId === null || tabId === openTabId) return null;
  const height = Math.round(FLOAT_WIDTH * aspect);
  return (
    <div
      data-component="mobile-browser-float"
      className="fixed z-40 overflow-hidden rounded-md border border-border bg-card shadow-lg"
      style={{ width: FLOAT_WIDTH, height: height + 44, right: position.right, bottom: `calc(${position.bottom}px + env(safe-area-inset-bottom))` }}
    >
      <div className="relative flex flex-col" style={{ height }}>
        <BrowserStreamView
          tabId={tabId}
          quality={PHONE_STREAM_QUALITY}
          maxFrameSize={{ width: FLOAT_WIDTH * 2, height: height * 2 }}
          isLinkLive={phoneLinkLive}
          sendsResize={false}
          onOutput={(output) => {
            if (output.type === 'viewport' && output.width > 0) setAspect(Math.min(2, Math.max(0.5, output.height / output.width)));
          }}
          onGone={close}
        />
        <div
          role="button"
          tabIndex={0}
          aria-label="Open the floating tab"
          className="absolute inset-0 touch-none"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture?.(event.pointerId);
            drag.current = { x: event.clientX, y: event.clientY, right: position.right, bottom: position.bottom, moved: false };
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (!start) return;
            const dx = event.clientX - start.x;
            const dy = event.clientY - start.y;
            if (!start.moved && Math.hypot(dx, dy) < DRAG_SLOP_PX) return;
            start.moved = true;
            setPosition({
              right: Math.min(Math.max(EDGE_PX, start.right - dx), window.innerWidth - FLOAT_WIDTH - EDGE_PX),
              bottom: Math.min(Math.max(EDGE_PX, start.bottom - dy), window.innerHeight - height - 44 - EDGE_PX),
            });
          }}
          onPointerUp={() => {
            const moved = drag.current?.moved ?? false;
            drag.current = null;
            if (!moved) onOpen(tabId);
          }}
          onPointerCancel={() => {
            drag.current = null;
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') onOpen(tabId);
          }}
        />
      </div>
      <div className="flex h-touch items-center justify-end border-t border-border">
        <button type="button" aria-label="Open" onClick={() => onOpen(tabId)} className="flex min-h-touch min-w-touch items-center justify-center text-foreground">
          <ExternalLink className="h-4 w-4" aria-hidden />
        </button>
        <button type="button" aria-label="Close floating tab" onClick={close} className="flex min-h-touch min-w-touch items-center justify-center text-foreground">
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>
    </div>
  );
}
