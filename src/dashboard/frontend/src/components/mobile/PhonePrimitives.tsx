/**
 * The shared parts of the phone screens (PAN-7942), for `/m` and the phone app's shell: the header of a
 * full-screen page, the list row, the bottom sheet, the confirmation sheet, and what a list says while it
 * loads, when it is empty and when it could not load.
 *
 * They hold no data and call no route, so they give a phone no right that the screen around them does
 * not have.
 */
import type { ReactNode } from 'react';
import { useEffect, useEffectEvent, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

import { MOBILE_ROW_AGE_CLASS, MOBILE_ROW_CLASS, MOBILE_ROW_MAIN_CLASS, MOBILE_ROW_META_CLASS, MOBILE_ROW_TITLE_CLASS, MobileEmptyState, MobileScreenHeader } from './brand';
import { isTopPhoneSheet, openPhoneSheet } from './phoneBack';

/** The header of a page that covers the tab bar: Back, then the title, which takes a second line when it is long. */
export function PhoneBackHeader({ title, onBack, trailing }: { title: ReactNode; onBack: () => void; trailing?: ReactNode }) {
  return (
    <MobileScreenHeader
      leading={
        <>
          <button type="button" onClick={onBack} className="-ml-2 min-h-touch min-w-touch shrink-0 px-2 text-sm font-medium text-foreground">
            Back
          </button>
          {/* Basis 0: the title gives way, so that the buttons on the right keep their size. */}
          <h1 className="line-clamp-2 min-w-0 flex-[1_1_0%] break-words text-sm font-medium text-foreground">{title}</h1>
        </>
      }
      trailing={trailing}
    />
  );
}

/** One item of a list: the title in full above its details, and the age beside them, or below with large text. */
export function PhoneRow({ title, meta, age, onOpen }: { title: ReactNode; meta?: ReactNode; age?: ReactNode; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} className={MOBILE_ROW_CLASS}>
      <span className={MOBILE_ROW_MAIN_CLASS}>
        <span className={MOBILE_ROW_TITLE_CLASS}>{title}</span>
        {meta ? <span className={MOBILE_ROW_META_CLASS}>{meta}</span> : null}
      </span>
      {age ? <span className={MOBILE_ROW_AGE_CLASS}>{age}</span> : null}
    </button>
  );
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface PhoneSheetProps {
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
  /** False hides the Close button and ignores Back and Escape: the sheet must be answered. */
  readonly closable?: boolean;
  /** `data-component` of the sheet, for tests and telemetry. */
  readonly name?: string;
}

/**
 * The bottom sheet: a scrim that closes it, a modal dialog above the bottom safe area, focus moved in and
 * kept inside, and back to the opener at the end. Close, Escape, the scrim and Back each close it once. It
 * renders into `document.body`: Broadsheet makes the direct children of `#root` transparent.
 */
export function PhoneSheet({ title, onClose, children, closable = true, name }: PhoneSheetProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const pressedScrim = useRef(false);
  const close = useEffectEvent(() => onClose());

  // Once per open.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const entry = { close: closable ? () => close() : null };
    const end = openPhoneSheet(entry);
    (closeRef.current ?? sheetRef.current)?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      const sheet = sheetRef.current;
      if (!sheet || !isTopPhoneSheet(entry)) return;
      if (event.key === 'Escape') {
        entry.close?.();
        return;
      }
      if (event.key !== 'Tab') return;
      const stops = [...sheet.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const active = document.activeElement;
      const outside = active === sheet || !sheet.contains(active);
      const next = event.shiftKey ? (outside || active === stops[0] ? stops.at(-1) : null) : (outside || active === stops.at(-1) ? stops[0] : null);
      if (!next) return;
      event.preventDefault();
      next.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      end();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [closable]);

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
      {/* The part of the screen above an open keyboard: a sheet fixed to the bottom would sit behind it on iOS. */}
      <div className="app-viewport-shell pointer-events-none z-50 flex flex-col justify-end">
        <div
          ref={sheetRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label={title}
          data-component={name}
          className="phone-scroll-column phone-surface pointer-events-auto flex max-h-[85%] flex-col gap-3 overflow-y-auto rounded-t-md border-t border-border bg-card px-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-2 outline-none"
        >
          <div className="flex min-h-touch items-center justify-between">
            <h2 className="min-w-0 break-words text-base font-medium text-foreground">{title}</h2>
            {closable && (
              <button ref={closeRef} type="button" aria-label="Close" onClick={onClose} className="-mr-2 flex min-h-touch min-w-touch shrink-0 items-center justify-center text-muted-foreground">
                <X className="h-5 w-5" aria-hidden />
              </button>
            )}
          </div>
          {children}
        </div>
      </div>
    </>,
    document.body,
  );
}

/** Asks before something is lost. `consequence` says what, `action` is the word on the button that does it. */
export function PhoneConfirmSheet({ title, consequence, action, onConfirm, onClose }: { title: string; consequence: string; action: string; onConfirm: () => void; onClose: () => void }) {
  return (
    <PhoneSheet title={title} onClose={onClose} name="phone-confirm-sheet">
      <p className="text-sm text-foreground">{consequence}</p>
      <button
        type="button"
        onClick={() => {
          onClose();
          onConfirm();
        }}
        className="min-h-touch w-full rounded-sm border border-border px-3 text-sm font-medium text-phone-danger active:bg-muted"
      >
        {action}
      </button>
      <button type="button" onClick={onClose} className="min-h-touch w-full rounded-sm border border-border px-3 text-sm font-medium text-foreground active:bg-muted">
        Cancel
      </button>
    </PhoneSheet>
  );
}

export type PhoneListPhase = 'loading' | 'error' | 'empty' | 'ready';

/** The fields of a React Query result that `phoneListPhase` reads. */
export interface PhoneListQuery {
  readonly dataUpdatedAt: number;
  readonly errorUpdatedAt: number;
  readonly isError: boolean;
  readonly isFetching: boolean;
  readonly isFetchedAfterMount: boolean;
}

/**
 * What a list may say. Rows stay while they are read again. "Empty" needs an answer: not while the first
 * read of this visit runs. An error stays, with its button, until a read succeeds, so a retry neither
 * takes the focus away nor calls the list empty.
 */
export function phoneListPhase(query: PhoneListQuery, count: number): PhoneListPhase {
  if (count > 0) return 'ready';
  if (query.isError || query.errorUpdatedAt > query.dataUpdatedAt) return 'error';
  if (query.dataUpdatedAt === 0) return 'loading';
  return query.isFetching && !query.isFetchedAfterMount ? 'loading' : 'empty';
}

export interface PhoneListStateProps {
  phase: Exclude<PhoneListPhase, 'ready'>;
  loading: string;
  empty?: { title: string; detail?: string; action?: ReactNode };
  error: { title: string; detail?: ReactNode };
  /** The words on the retry button, such as "Load the projects again". */
  retry: string;
  /** The read runs again now. */
  retrying: boolean;
  onRetry: () => void;
}

/** Keeps its place and the focus while the read runs; a second press then does nothing. */
export function PhoneRetryButton({ label, busy, onRetry }: { label: string; busy: boolean; onRetry: () => void }) {
  return (
    <button
      type="button"
      aria-disabled={busy}
      onClick={() => {
        if (!busy) onRetry();
      }}
      className="min-h-touch rounded-sm border border-border px-4 text-sm font-medium text-foreground active:bg-muted"
    >
      {busy ? 'Trying again…' : label}
    </button>
  );
}

/** The place of a list without rows. An error is announced and always has a button that names what it does. */
export function PhoneListState({ phase, loading, empty, error, retry, retrying, onRetry }: PhoneListStateProps) {
  if (phase === 'loading') {
    return (
      <div role="status" aria-busy="true">
        <MobileEmptyState title={loading} />
      </div>
    );
  }
  if (phase === 'empty') return <MobileEmptyState title={empty?.title ?? ''} detail={empty?.detail} action={empty?.action} />;
  return (
    <div role="alert">
      <MobileEmptyState
        title={error.title}
        detail={error.detail}
        action={
          <PhoneRetryButton label={retry} busy={retrying} onRetry={onRetry} />
        }
      />
    </div>
  );
}
