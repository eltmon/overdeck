/**
 * The composer's shared trigger menu (PAN-5662): one presentational listbox
 * and one keyboard handler serve the `/` commands, `@` files and `$` skills
 * menus. Callers pass rows that are already filtered and ordered; the menu
 * puts a heading over each run of one category (PAN-7868: a category can come
 * back later in the list), highlights the filter, closes on a click outside,
 * and keeps the selected row in view. It renders into `document.body` (PAN-7493):
 * a size container around the composer would become the containing block of its
 * fixed position, and inside a form a row click would submit it.
 */
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import styles from '../CommandDeck/styles/command-deck.module.css';
import { anySpelling } from './slashCommandFilter';
import type { SlashCommand } from './slashCommandTypes';

export function renderHighlightedText(text: string, filter: string, className: string) {
  if (!filter) return text;

  const matchIndex = anySpelling(text).indexOf(anySpelling(filter));

  if (matchIndex < 0) return text;

  const matchEnd = matchIndex + filter.length;
  return (
    <>
      {text.slice(0, matchIndex)}
      <mark className={className}>{text.slice(matchIndex, matchEnd)}</mark>
      {text.slice(matchEnd)}
    </>
  );
}

/** PAN-6034 NFR-2: menus keep this gap to the viewport edges. */
const VIEWPORT_MARGIN = 8;
/** Matches `.slashMenu` max-width; at or below the narrow breakpoint the menu spans the viewport. */
const MENU_MAX_WIDTH = 360;
const NARROW_VIEWPORT = 640;

/** The menu's CSS height cap (`.slashMenu` max-height). */
const MENU_MAX_HEIGHT = 'min(60vh, 480px)';
const ANCHOR_GAP = 4;

type MenuPosition = { left: number; right?: number; maxHeight?: string } & ({ bottom: number } | { top: number });

/**
 * Fixed-position style that keeps the menu inside the viewport. It opens above
 * the anchor (the conversation composer sits at the bottom of the screen)
 * unless there is more room below, as on Home, where the composer is near the
 * top; its height is capped to the room on the chosen side.
 */
function menuPosition(anchorRect: DOMRect | null): MenuPosition {
  if (!anchorRect) return { bottom: 0, left: 0 };
  const roomAbove = anchorRect.top - ANCHOR_GAP - VIEWPORT_MARGIN;
  const roomBelow = window.innerHeight - anchorRect.bottom - ANCHOR_GAP - VIEWPORT_MARGIN;
  const above = roomAbove >= Math.min(480, window.innerHeight * 0.6) || roomAbove >= roomBelow;
  const vertical = above
    ? { bottom: window.innerHeight - anchorRect.top + ANCHOR_GAP, maxHeight: `min(${MENU_MAX_HEIGHT}, ${Math.max(roomAbove, 0)}px)` }
    : { top: anchorRect.bottom + ANCHOR_GAP, maxHeight: `min(${MENU_MAX_HEIGHT}, ${Math.max(roomBelow, 0)}px)` };
  if (window.innerWidth <= NARROW_VIEWPORT) return { ...vertical, left: VIEWPORT_MARGIN, right: VIEWPORT_MARGIN };
  const width = Math.min(MENU_MAX_WIDTH, window.innerWidth - 2 * VIEWPORT_MARGIN);
  return { ...vertical, left: Math.max(VIEWPORT_MARGIN, Math.min(anchorRect.left, window.innerWidth - width - VIEWPORT_MARGIN)) };
}

export interface TriggerMenuProps {
  /** Rows, already filtered and in display order. */
  items: SlashCommand[];
  /** The typed filter, used only for highlighting. */
  filter: string;
  selectedIndex: number;
  onSelect: (item: SlashCommand) => void;
  onClose: () => void;
  anchorRect: DOMRect | null;
  ariaLabel: string;
  /** Shown as one non-selectable row when `items` is empty; without it an empty menu renders nothing. */
  hint?: string;
  /** PAN-6034: rendered above the rows, inside the menu. */
  header?: ReactNode;
  /** PAN-6034: rendered below the rows, inside the menu. */
  footer?: ReactNode;
}

export function TriggerMenu({ items, filter, selectedIndex, onSelect, onClose, anchorRect, ariaLabel, hint, header, footer }: TriggerMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest(`.${styles.slashMenu}`)) {
        onClose();
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [onClose]);

  // Scroll the selected item into view
  useEffect(() => {
    if (menuRef.current) {
      const selected = menuRef.current.querySelector('[aria-selected="true"]');
      if (selected && typeof (selected as HTMLElement).scrollIntoView === 'function') {
        (selected as HTMLElement).scrollIntoView({ block: 'nearest' });
      }
    }
  }, [selectedIndex]);

  if (items.length === 0 && !hint) return null;

  const position = menuPosition(anchorRect);
  const greyedRows = items.filter((item) => item.disabledReason).length;

  // One group per run of a category, so the rows on screen keep the order of `items`.
  const runs: { category: string; start: number; items: SlashCommand[] }[] = [];
  items.forEach((item, index) => {
    const category = item.category || 'Commands';
    const last = runs.at(-1);
    if (last?.category === category) last.items.push(item);
    else runs.push({ category, start: index, items: [item] });
  });

  return createPortal(
    <div
      ref={menuRef}
      className={styles.slashMenu}
      style={position}
      role="listbox"
      aria-label={ariaLabel}
    >
      {header}
      {items.length === 0 && <div className={styles.slashMenuHint}>{hint}</div>}
      {/* PAN-7868: the greyed rows can be far below the rows that can be picked. */}
      {greyedRows > 0 && greyedRows < items.length && (
        <div className={styles.slashMenuHint}>
          {greyedRows === 1
            ? "1 matching skill can't run here. It is at the end of the list."
            : `${greyedRows} matching skills can't run here. They are at the end of the list.`}
        </div>
      )}
      {runs.map((run, runNumber) => (
        <div key={`${runNumber}-${run.category}`}>
          <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground px-3 py-1.5">
            {run.category}
          </div>
          {run.items.map((item, indexInRun) => {
            const globalIndex = run.start + indexInRun;
            const selected = globalIndex === selectedIndex && !item.disabledReason;
            const labelMatches = filter ? anySpelling(item.label).includes(anySpelling(filter)) : false;
            return (
              <button
                key={item.id}
                className={`${styles.slashMenuItem} ${selected ? styles.slashMenuItemSelected : ''} ${item.disabledReason ? styles.slashMenuItemDisabled : ''}`}
                // Keep focus and the caret in the editor: the @ and $ menus splice at the live selection.
                onMouseDown={(e) => e.preventDefault()}
                // Not the `disabled` attribute: a click on such a button takes the focus from the editor.
                onClick={() => { if (!item.disabledReason) onSelect(item); }}
                role="option"
                aria-selected={selected}
                aria-disabled={item.disabledReason ? true : undefined}
              >
                {item.tag ? (
                  // PAN-6034: a tag ("yours") sits at the end of the name's line.
                  <span className="flex w-full items-baseline gap-2">
                    <span className={styles.slashMenuLabel}>
                      {labelMatches ? renderHighlightedText(item.label, filter, styles.slashMenuMatch) : item.label}
                    </span>
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">{item.tag}</span>
                  </span>
                ) : (
                  <span className={styles.slashMenuLabel}>
                    {labelMatches
                      ? renderHighlightedText(item.label, filter, styles.slashMenuMatch)
                      : item.label}
                  </span>
                )}
                <span className={styles.slashMenuDescription}>
                  {item.disabledReason ? item.disabledReason : labelMatches
                    ? item.description
                    : renderHighlightedText(item.description, filter.trim(), styles.slashMenuMatch)}
                </span>
              </button>
            );
          })}
        </div>
      ))}
      {footer}
    </div>,
    document.body,
  );
}

export interface TriggerMenuKeysOptions {
  open: boolean;
  rowCount: number;
  selectedIndex: number;
  setSelectedIndex: (update: (index: number) => number) => void;
  onSelectIndex: (index: number) => void;
  onClose: () => void;
  /** Tab inserts the selected row (`@`, `$`); otherwise Tab only closes the menu (`/`). */
  tabSelects: boolean;
}

/**
 * Arrow keys move, Enter selects when rows exist, Escape closes, Tab selects
 * or closes. Listens on the document in the capture phase so it runs before
 * Lexical's own keydown handling. The listener is added in a layout effect,
 * in the same commit that puts the menu on screen: a passive effect flushes
 * after paint, and a key fired in that gap (PAN-5722) would reach Lexical's
 * own handler instead of the menu.
 */
export function useTriggerMenuKeys({
  open,
  rowCount,
  selectedIndex,
  setSelectedIndex,
  onSelectIndex,
  onClose,
  tabSelects,
}: TriggerMenuKeysOptions): void {
  useLayoutEffect(() => {
    if (!open) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      // An IME confirmation Enter belongs to the composition, never the menu.
      if (e.isComposing) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        if (rowCount > 0) setSelectedIndex((i) => (i + 1) % rowCount);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        if (rowCount > 0) setSelectedIndex((i) => (i - 1 + rowCount) % rowCount);
      } else if (e.key === 'Enter') {
        if (rowCount > 0 && selectedIndex < rowCount) {
          e.preventDefault();
          e.stopPropagation();
          onSelectIndex(selectedIndex);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'Tab') {
        if (tabSelects && rowCount > 0 && selectedIndex < rowCount) {
          e.preventDefault();
          e.stopPropagation();
          onSelectIndex(selectedIndex);
        } else {
          onClose();
        }
      }
    };

    // Use capture phase so we intercept before Lexical's keydown handler
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [open, rowCount, selectedIndex, setSelectedIndex, onSelectIndex, onClose, tabSelects]);
}

/** The caret's rect, or the editor root's bounds when the caret has no measurable rect (empty editor). */
export function caretAnchorRect(root: HTMLElement): DOMRect {
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0) {
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0 || rect.top > 0 || rect.left > 0 || rect.bottom > 0) {
      return rect;
    }
  }
  return root.getBoundingClientRect();
}
