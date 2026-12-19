/**
 * The composer's Send menu (PAN-5295 D2-11, parent D-6): how a message reaches
 * a busy agent. It replaces the native delivery `<select>` (PAN-4292, PAN-4641)
 * with a menu button in the picker style; the posted values are unchanged.
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Clock } from 'lucide-react';
import type { HarnessSteerKind } from '@overdeck/contracts';
import { useFloatingPickerPosition } from './useFloatingPickerPosition';
import { sendModeButtonLabel, sendModes, type DeliverAs } from './composerControlLabels';
import styles from '../CommandDeck/styles/command-deck.module.css';

export type { DeliverAs } from './composerControlLabels';

interface SendModeMenuProps {
  value: DeliverAs;
  onChange: (value: DeliverAs) => void;
  steerKind: HarnessSteerKind;
  sessionAlive: boolean;
  /** PAN-4641: offer "when the limit resets" (the server holds the message). */
  scheduleAvailable?: boolean;
  /**
   * PAN-6034 FR-13: Home, before a conversation exists. Only "normally" and
   * "when the limit resets" (no running turn to interrupt or wait for), and the
   * button works without a session.
   */
  newConversation?: boolean;
  /** PAN-6168: render a compact label too; the Home composer's CSS shows it when the card is narrow. */
  collapsible?: boolean;
}

export function SendModeMenu({ value, onChange, steerKind, sessionAlive, scheduleAvailable = false, newConversation = false, collapsible = false }: SendModeMenuProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const { style: dropdownStyle } = useFloatingPickerPosition(open, ref, dropdownRef, { preferredHeight: 240 });
  const modes = sendModes(steerKind, scheduleAvailable, newConversation);
  const selected = modes.find((mode) => mode.value === value) ?? modes[0]!;
  const buttonLabel = sendModeButtonLabel({ value, steerKind, scheduleAvailable, newConversation });

  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      const target = e.target as Node;
      if (ref.current?.contains(target) || dropdownRef.current?.contains(target)) return;
      setOpen(false);
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  return (
    <div ref={ref} className={styles.pickerContainer}>
      <button
        className={styles.pickerBtn}
        onClick={() => setOpen((o) => !o)}
        disabled={!sessionAlive && !newConversation}
        title={collapsible ? `${buttonLabel} · How your message reaches a busy agent` : 'How your message reaches a busy agent'}
        aria-label={collapsible ? buttonLabel : undefined}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span className={collapsible ? `${styles.pickerLabel} ${styles.pickerLabelFull}` : styles.pickerLabel}>{buttonLabel}</span>
        {collapsible && (
          <span className={styles.pickerLabelCompact} aria-hidden="true">
            <Clock size={12} className="shrink-0" />
            <span className="min-w-0 truncate">{selected.short}</span>
          </span>
        )}
        <ChevronDown size={11} />
      </button>

      {open && createPortal(
        <div ref={dropdownRef} role="menu" aria-label="Send" className={styles.pickerDropdown} style={dropdownStyle}>
          <div className="flex w-full flex-col p-1">
            {modes.map((mode) => (
              <button
                key={mode.value}
                role="menuitemradio"
                aria-checked={mode.value === selected.value}
                className={`${styles.pickerOption} flex-col gap-0.5 ${mode.value === selected.value ? styles.pickerOptionActive : ''}`}
                onClick={() => {
                  onChange(mode.value);
                  setOpen(false);
                }}
                title={mode.title}
                type="button"
              >
                <span className="flex w-full items-baseline gap-3">
                  <span className="font-medium">{mode.label}</span>
                  {mode.keycap && <kbd className="ml-auto text-muted-foreground">{mode.keycap}</kbd>}
                </span>
                <span className="block text-muted-foreground">{mode.description}</span>
              </button>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
