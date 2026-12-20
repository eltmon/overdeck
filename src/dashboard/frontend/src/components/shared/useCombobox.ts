/**
 * The keyboard and ARIA behaviour of a text field with a list of options
 * (PAN-6887). The caller owns the text, the options and their markup, and
 * spreads `inputProps`, `listProps` and `optionProps(index)` on them.
 *
 * Two modes: a popup that opens on focus and closes on blur, Escape or a
 * choice, and `inline`, where the list is part of the page. `multiline`
 * (PAN-6899) adapts the popup to a textarea, which may not have the combobox
 * role and needs its own Enter, arrows and Escape.
 */
import { useId, useState, type KeyboardEvent, type MouseEvent } from 'react';

export interface ComboboxOptions {
  count: number;
  onChoose: (index: number, by: 'key' | 'mouse') => void;
  /** The list is part of the page, not a popup: always expanded, Escape is left to the caller. */
  inline?: boolean;
  /** The field is a textarea: no combobox role, Escape and Shift+Enter are left to the caller, and arrows and Enter act only while options show. */
  multiline?: boolean;
}

export function useCombobox({ count, onChoose, inline = false, multiline = false }: ComboboxOptions) {
  const listId = useId();
  const [popupOpen, setPopupOpen] = useState(false);
  const [highlighted, setActive] = useState(0);
  const open = inline || popupOpen;
  // The options can shrink without a key press, so the stored index is clamped when read.
  const active = Math.max(0, Math.min(highlighted, count - 1));
  const optionId = (index: number) => `${listId}-option-${index}`;

  const moveTo = (index: number) => {
    setActive(index);
    document.getElementById(optionId(index))?.scrollIntoView?.({ block: 'nearest' });
  };

  const choose = (index: number, by: 'key' | 'mouse') => {
    setActive(0);
    setPopupOpen(false);
    onChoose(index, by);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    // Enter and the arrows belong to the input method while it composes text.
    if (event.nativeEvent.isComposing) return;
    // Escape is the caller's too: the popup branch below stops its propagation, so the parent would never see it.
    if (multiline && (event.key === 'Escape' || !open || count === 0 || event.shiftKey)) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setPopupOpen(true);
      moveTo(Math.max(0, Math.min(active + 1, count - 1)));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveTo(Math.max(active - 1, 0));
    } else if (event.key === 'Enter' && open && count > 0) {
      event.preventDefault();
      // A held key repeats: it must not choose and then act on the choice.
      if (!event.repeat) choose(active, 'key');
    } else if (event.key === 'Escape' && !inline) {
      if (open) event.stopPropagation();
      setPopupOpen(false);
    }
  };

  return {
    open,
    active,
    setActive,
    /** Call when the text changes: the first option is highlighted again and a popup opens. */
    onTextChange: () => {
      moveTo(0);
      setPopupOpen(true);
    },
    inputProps: {
      ...(multiline ? {} : { role: 'combobox' as const, 'aria-expanded': open }),
      'aria-autocomplete': 'list' as const,
      'aria-controls': !multiline || (open && count > 0) ? listId : undefined,
      'aria-activedescendant': open && count > 0 ? optionId(active) : undefined,
      onKeyDown,
      ...(inline ? {} : { onFocus: () => setPopupOpen(true), onBlur: () => setPopupOpen(false) }),
    },
    listProps: { id: listId, role: 'listbox' as const },
    optionProps: (index: number) => ({
      id: optionId(index),
      role: 'option' as const,
      'aria-selected': index === active,
      // mousedown, not click: the input's blur would close a popup first.
      onMouseDown: (event: MouseEvent) => {
        event.preventDefault();
        choose(index, 'mouse');
      },
    }),
  };
}
