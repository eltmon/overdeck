/**
 * EffortPicker (PAN-451)
 *
 * Selector for effort level (low/medium/high/xhigh/max) to pass as --effort flag.
 * Selection is persisted to localStorage.
 */

import { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Brain, ChevronDown } from 'lucide-react';
import { EFFORT_LEVELS, isEffortLevel, type EffortLevel } from '@overdeck/contracts';
import { useFloatingPickerPosition } from './useFloatingPickerPosition';
import { EFFORT_SOURCE_LABELS, type EffortChip } from './effortChip';
import { effortButtonLabel, SHORT_LABELS } from './composerControlLabels';
import styles from '../CommandDeck/styles/command-deck.module.css';

// ─── Effort definitions ───────────────────────────────────────────────────────

export type { EffortLevel };
export { SHORT_LABELS } from './composerControlLabels';

const EFFORT_LABELS: Record<EffortLevel, string> = { low: 'Low', medium: 'Medium', high: 'High (default)', xhigh: 'Extra High', max: 'Max' };
const EFFORT_OPTIONS = EFFORT_LEVELS.map((id) => ({ id, label: EFFORT_LABELS[id] }));

const EFFORT_STORAGE_KEY = 'conv-composer-effort';
// Operator default: 'high' — xhigh/max cost far more for almost no extra ROI
// (operator decision 2026-07-09). Models that don't list 'high' in
// MODEL_EFFORT_SUPPORT fall back to 'medium' in the selected= lookup below.
const DEFAULT_EFFORT: EffortLevel = 'high';

export function loadStoredEffort(): EffortLevel {
  try {
    const stored = localStorage.getItem(EFFORT_STORAGE_KEY);
    if (isEffortLevel(stored)) {
      return stored;
    }
  } catch {
    // Ignore
  }
  return DEFAULT_EFFORT;
}

// ─── Component ────────────────────────────────────────────────────────────────

interface EffortPickerProps {
  value: EffortLevel;
  onChange: (effort: EffortLevel) => void;
  disabled?: boolean;
  /** PAN-4255: a running session's effective level and its source; the button reads `Thinking: <level>`, the source is in its title (PAN-5295). */
  chip?: EffortChip | null;
  /** A live change is in flight. */
  pending?: boolean;
  title?: string;
  /** Effort level IDs available for the current model. Empty = not supported. */
  availableLevels?: readonly string[];
  /** PAN-6168: render a compact label too; the Home composer's CSS shows it when the card is narrow. */
  collapsible?: boolean;
}

export function EffortPicker({ value, onChange, disabled = false, availableLevels, chip = null, pending = false, title, collapsible = false }: EffortPickerProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const { style: dropdownStyle } = useFloatingPickerPosition(open, ref, dropdownRef, { preferredHeight: 240 });

  // If model doesn't support effort, show a hint instead
  const noEffort = availableLevels !== undefined && availableLevels.length === 0;
  const filteredLevels = availableLevels && availableLevels.length > 0
    ? EFFORT_OPTIONS.filter((e) => availableLevels.includes(e.id))
    : EFFORT_OPTIONS;

  const selected =
    filteredLevels.find((e) => e.id === value)
    ?? filteredLevels.find((e) => e.id === 'medium')
    ?? filteredLevels[0]
    ?? EFFORT_OPTIONS[1]!;

  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      const target = e.target as Node;
      if (ref.current?.contains(target) || dropdownRef.current?.contains(target)) return;
      setOpen(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [open]);

  function handleSelect(effort: EffortLevel) {
    onChange(effort);
    localStorage.setItem(EFFORT_STORAGE_KEY, effort);
    setOpen(false);
  }

  // PAN-5295 D2-12: "Thinking: <level>"; the source moves to the tooltip.
  // `noEffort` already guards the only case effortButtonLabel returns null (availableLevels: []).
  const buttonLabel = effortButtonLabel({ value, availableLevels, chip, pending })!;
  const buttonTitle = [title, chip?.source ? `Source: ${EFFORT_SOURCE_LABELS[chip.source]}` : null].filter(Boolean).join(' · ') || undefined;
  const compactLabel = pending ? 'Applying…' : SHORT_LABELS[chip ? chip.level : selected.id].toLowerCase();

  if (noEffort) {
    return (
      <div className={styles.pickerContainer}>
        <span className={styles.pickerHint}>effort n/a for this model</span>
      </div>
    );
  }

  return (
    <div ref={ref} className={styles.pickerContainer}>
      <button
        className={styles.pickerBtn}
        onClick={() => setOpen((o) => !o)}
        disabled={disabled}
        title={collapsible ? [buttonLabel, buttonTitle].filter(Boolean).join(' · ') : buttonTitle}
        aria-label={collapsible ? buttonLabel : undefined}
        type="button"
        data-testid="effort-chip"
        data-observed={chip ? String(chip.observed) : undefined}
      >
        <span className={collapsible ? `${styles.pickerLabel} ${styles.pickerLabelFull}` : styles.pickerLabel}>{buttonLabel}</span>
        {collapsible && (
          <span className={styles.pickerLabelCompact} aria-hidden="true">
            <Brain size={12} className="shrink-0" />
            <span className="min-w-0 truncate">{compactLabel}</span>
          </span>
        )}
        <ChevronDown size={11} />
      </button>

      {open && createPortal(
        <div
          ref={dropdownRef}
          data-testid="effort-picker-dropdown"
          className={styles.pickerDropdown}
          style={dropdownStyle}
        >
          {filteredLevels.map((level) => (
            <button
              key={level.id}
              className={`${styles.pickerOption} ${level.id === value ? styles.pickerOptionActive : ''}`}
              onClick={() => handleSelect(level.id)}
              type="button"
            >
              {level.label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
