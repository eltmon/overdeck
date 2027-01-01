/**
 * The top bar's "To approve · N" button and its panel (PAN-7881 WI-4), right after "Needs you" and
 * never part of its number: agents can read "Needs you", and only the owner reads this.
 *
 * It exists only while something waits or somebody else can write (D-18). A leaf: it must never move
 * into AppChrome or App.
 */
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { markNoticeSeen, showsToApprove, TO_APPROVE_NOTICE, useToApprove } from '../../lib/toApprove';
import { ToApproveList } from './ToApproveList';

const NOTICE_TOAST = 'to-approve-notice';

export function ToApproveIndicator() {
  const queryClient = useQueryClient();
  const { feed } = useToApprove();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // The open panel shows the same notice.
  const announce = feed.othersCanWrite && !feed.noticeSeen && !open;

  useEffect(() => {
    if (!announce) return;
    toast(TO_APPROVE_NOTICE, { id: NOTICE_TOAST, duration: Infinity, action: { label: 'Got it', onClick: () => void markNoticeSeen(queryClient) } });
    // Read on another device, the panel opened, or the page is left.
    return () => { toast.dismiss(NOTICE_TOAST); };
  }, [announce, queryClient]);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    const onDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!showsToApprove(feed)) return null;
  const count = feed.entries.length;
  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${count} ${count === 1 ? 'message waits' : 'messages wait'} for your approval`}
        data-testid="to-approve-indicator"
        onClick={() => setOpen((value) => !value)}
        className={`chrome-control inline-flex h-7 items-center gap-[7px] whitespace-nowrap rounded-md border px-2.5 text-[12.5px] text-foreground transition-colors hover:bg-accent group-data-[out~=padding]/topbar:gap-1 group-data-[out~=padding]/topbar:px-1.5 ${count > 0 ? 'badge-border-state-needs-you badge-bg-state-needs-you' : 'border-border bg-card'}`}
      >
        <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${count > 0 ? 'bg-state-needs-you' : 'bg-state-waiting'}`} />
        <span className="max-sm:hidden group-data-[out~=sign-words]/topbar:hidden">To approve · </span>
        <span className="tabular-nums">{count}</span>
      </button>
      {open && (
        <div
          ref={panelRef}
          role="dialog"
          aria-label="To approve"
          tabIndex={-1}
          data-testid="to-approve-panel"
          className="absolute right-0 top-full z-50 mt-1.5 max-h-[min(80vh,760px)] w-[440px] space-y-2 overflow-y-auto rounded-lg border border-border bg-popover p-2 shadow-lg outline-none max-sm:fixed max-sm:inset-x-2 max-sm:top-14 max-sm:w-auto"
        >
          <div className="px-1 pt-0.5">
            <h2 className="eyebrow">To approve</h2>
            <p className="text-xs text-muted-foreground">Messages of other people, and what Overdeck wants to send. No model reads a message before you approve it or its countdown ends.</p>
          </div>
          <ToApproveList feed={feed} />
        </div>
      )}
    </div>
  );
}
