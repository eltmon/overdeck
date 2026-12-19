/**
 * PAN-6714 WI-5: the conversation composer's "…" overflow menu. Below 480px
 * of toolbar container width, the Thinking and Send controls leave the row
 * and render here instead, each with its full label.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { MoreHorizontal } from 'lucide-react';
import styles from '../CommandDeck/styles/command-deck.module.css';

export interface ComposerOverflowMenuProps {
  title: string;
  disabled?: boolean;
  children: ReactNode;
}

export function ComposerOverflowMenu({ title, disabled = false, children }: ComposerOverflowMenuProps) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    // A portaled picker dropdown (EffortPicker/SendModeMenu, both inside
    // this panel) renders to document.body, outside wrapperRef: without
    // this guard, picking an option there closes the panel — and unmounts
    // the picker — before the option's own click handler runs.
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Element | null;
      if (target?.closest?.(`.${styles.pickerDropdown}`)) return;
      if (wrapperRef.current?.contains(target)) return;
      setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={wrapperRef} className="relative inline-flex">
      <button
        className={styles.voiceToolbarButton}
        onClick={() => setOpen((value) => !value)}
        disabled={disabled}
        type="button"
        aria-label="More options"
        title={title}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="composer-overflow-button"
      >
        <MoreHorizontal size={16} />
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="More options"
          data-testid="composer-overflow-panel"
          className="absolute bottom-full left-0 z-50 mb-2 flex flex-col items-start gap-1 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          {children}
        </div>
      )}
    </div>
  );
}
