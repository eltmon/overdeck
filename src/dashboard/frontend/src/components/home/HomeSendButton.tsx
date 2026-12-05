/**
 * PAN-6032 (WI-5, FR-5) — the Home composer's split send button. The primary
 * half starts a conversation; the arrow half opens the "When you send" menu,
 * one row per route from `homeSendRoutes`. The menu is built the way
 * `components/chat/SendModeMenu.tsx` builds its menu: portaled to the body,
 * positioned by `useFloatingPickerPosition`, closed by an outside mousedown
 * or Escape. The arrow half stays enabled with empty text so the routes stay
 * discoverable; the rows and the primary half follow `disabled`.
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, SendHorizontal } from 'lucide-react';
import { useFloatingPickerPosition } from '../chat/useFloatingPickerPosition';
import type { HomeRoute, HomeRouteId } from './homeComposerIntents';
import styles from '../CommandDeck/styles/command-deck.module.css';

export interface HomeSendButtonProps {
  routes: HomeRoute[];
  disabled: boolean;
  onSend: (id: HomeRouteId) => void;
}

export function HomeSendButton({ routes, disabled, onSend }: HomeSendButtonProps) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const arrowRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { style: menuStyle } = useFloatingPickerPosition(open, wrapperRef, menuRef, { preferredHeight: 240 });

  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      const target = e.target as Node;
      if (wrapperRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    function handleKey(e: KeyboardEvent) {
      // Escape returns focus to the arrow; an outside click leaves focus where it lands.
      if (e.key === 'Escape') {
        setOpen(false);
        arrowRef.current?.focus();
      }
    }
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  return (
    <div ref={wrapperRef} className="inline-flex shrink-0">
      <button
        type="button"
        className={styles.sendButton}
        style={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }}
        aria-label="Start a conversation"
        title="Start a conversation (Enter)"
        disabled={disabled}
        onClick={() => onSend('conversation')}
      >
        <SendHorizontal size={16} />
      </button>
      <button
        ref={arrowRef}
        type="button"
        className="grid h-8 w-[22px] place-items-center rounded-r-lg border-l border-primary-foreground/25 bg-primary text-primary-foreground"
        aria-label="Other ways to send"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <ChevronDown size={12} />
      </button>

      {open && createPortal(
        <div ref={menuRef} role="menu" aria-label="When you send" className={styles.pickerDropdown} style={menuStyle}>
          <div className="flex w-full flex-col p-1">
            <div className="px-2 pb-0.5 pt-1.5 text-[11px] text-muted-foreground">When you send</div>
            {routes.map((route) => (
              <button
                key={route.id}
                type="button"
                role="menuitem"
                className={`${styles.pickerOption} flex-col gap-0.5`}
                disabled={disabled}
                onClick={() => {
                  onSend(route.id);
                  setOpen(false);
                }}
              >
                <span className="flex w-full items-baseline gap-3">
                  <span>{route.label}</span>
                  {route.keycap && <kbd className="ml-auto text-muted-foreground">{route.keycap}</kbd>}
                </span>
                <span className="block text-muted-foreground">{route.sub}</span>
              </button>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
