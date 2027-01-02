/**
 * The only Toaster of the page: App renders the popout windows, the phone page and the dashboard,
 * and `main.tsx` mounts this beside it.
 *
 * PAN-8531: while a shared `Modal` is open on a narrow screen, the dialog is a sheet at the bottom
 * of the window, so toasts go to the top. `--toast-room` on the root element then says how much of
 * the top they need, and `Modal.module.css` ends a tall sheet below them.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Toaster } from 'sonner';
import { isPhonePage } from '../../lib/phonePage';
import { useModalOpen } from './modalOpen';

// The breakpoint of both sonner and Modal.module.css.
const NARROW = '(max-width: 600px)';

function subscribeNarrow(listener: () => void): () => void {
  const query = window.matchMedia(NARROW);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

const isNarrow = () => window.matchMedia(NARROW).matches;

/** The height that the toasts need at the top of the window, in px; 0 when none stands there. */
function toastRoom(box: HTMLElement): number {
  const list = box.querySelector<HTMLElement>('[data-sonner-toaster][data-y-position="top"]');
  const count = list?.querySelectorAll('[data-sonner-toast]:not([data-removed="true"])').length ?? 0;
  if (!list || !count) return 0;
  // 14 px is sonner's gap: one below the front toast, and one for each of the two that peek out under it.
  const room = list.getBoundingClientRect().top + parseFloat(list.style.getPropertyValue('--front-toast-height')) + 14 * Math.min(count, 3);
  // Without a height yet this is NaN; the next change of the style brings the number.
  return Number.isNaN(room) ? 0 : room;
}

export function PageToaster() {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const modalOpen = useModalOpen();
  const narrow = useSyncExternalStore(subscribeNarrow, isNarrow);
  // On the phone, toasts stand at the top, below the notch, so they do not cover the composer (PAN-7869).
  const [phone] = useState(isPhonePage);
  const top = phone || (narrow && modalOpen);

  // Sonner draws a toast after the effects of `useSonner()` run, so watch what it draws.
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const measure = () => document.documentElement.style.setProperty('--toast-room', `${toastRoom(box)}px`);
    const observer = new MutationObserver(measure);
    observer.observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'data-removed'] });
    measure();
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty('--toast-room');
    };
  }, []);

  return (
    <div ref={boxRef} style={{ display: 'contents' }}>
      <Toaster
        position={top ? 'top-center' : undefined}
        mobileOffset={phone ? { top: 'calc(env(safe-area-inset-top) + 16px)' } : undefined}
      />
    </div>
  );
}
