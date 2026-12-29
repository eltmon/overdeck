/**
 * MobileSheet — the phone browser's bottom sheet (PAN-6051): the new-tab sheet, the More menu,
 * page prompts and the transcript-link actions. Built like the `/m` Settings sheet: a scrim that
 * closes it, a modal dialog pinned to the bottom with the safe-area inset, a Close button of full tap size,
 * Escape to close and focus moved in on open and back to the opener on close. It renders into
 * `document.body`: the broadsheet theme makes the direct children of `#root` transparent.
 */
import { X } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface MobileSheetProps {
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
  /** False hides the Close button (a page prompt must be answered). */
  readonly closable?: boolean;
}

export function MobileSheet({ title, onClose, children, closable = true }: MobileSheetProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const pressedScrim = useRef(false);
  const escape = useEffectEvent(() => {
    if (closable) onClose();
  });
  // Once per open: focus in, Escape closes, focus back to the opener on close.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sheetRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') escape();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return createPortal(
    <>
      {/* Closes only on a press that started on the scrim: the click that ends the long press
          which opened a sheet (the page context menu) lands here and must not close it. */}
      <div
        className="fixed inset-0 z-50 bg-overlay-scrim"
        aria-hidden
        onPointerDown={(event) => {
          pressedScrim.current = event.target === event.currentTarget;
        }}
        onClick={() => {
          if (closable && pressedScrim.current) onClose();
          pressedScrim.current = false;
        }}
      />
      <div
        ref={sheetRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="phone-scroll-column phone-surface fixed inset-x-0 bottom-0 z-50 flex max-h-[85vh] flex-col gap-3 overflow-y-auto rounded-t-md border-t border-border bg-card px-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-2 outline-none"
      >
        <div className="flex min-h-touch items-center justify-between">
          <h2 className="text-base font-medium text-foreground">{title}</h2>
          {closable && (
            <button type="button" aria-label="Close" onClick={onClose} className="-mr-2 flex min-h-touch min-w-touch items-center justify-center text-muted-foreground">
              <X className="h-5 w-5" aria-hidden />
            </button>
          )}
        </div>
        {children}
      </div>
    </>,
    document.body,
  );
}

/** One full-width row of a sheet: a full tap target with a label and an optional detail line. */
export function SheetItem({ label, detail, onClick, disabled, checked }: { label: string; detail?: string; onClick: () => void; disabled?: boolean; checked?: boolean }) {
  return (
    <button
      type="button"
      role={checked === undefined ? undefined : 'menuitemcheckbox'}
      aria-checked={checked}
      disabled={disabled}
      onClick={onClick}
      className="flex min-h-touch w-full items-center justify-between gap-3 rounded-md px-2 text-left text-sm text-foreground active:bg-muted disabled:text-muted-foreground"
    >
      <span className="min-w-0">
        <span className="block">{label}</span>
        {detail && <span className="block text-xs text-muted-foreground">{detail}</span>}
      </span>
      {checked && <span aria-hidden>✓</span>}
    </button>
  );
}
