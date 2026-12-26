/**
 * Previous and next message from the keyboard, also from the message box and
 * when the column has no room (PAN-7204). Registers per conversation panel, like
 * the bookmark shortcuts. Renders nothing and never moves the focus.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { useShortcut, type ShortcutDef } from '../../../lib/shortcuts/registry';
import type { ShortcutKeys } from '../../../lib/shortcuts/keys';
import { isShortcutTargetPanel } from '../bookmarks/bookmarkShortcutTargets';

const PREVIOUS_MESSAGE_KEYS: ShortcutKeys = { mac: 'Ctrl+Alt+K', other: 'Ctrl+Alt+K' };
const NEXT_MESSAGE_KEYS: ShortcutKeys = { mac: 'Ctrl+Alt+J', other: 'Ctrl+Alt+J' };

export function MessageBarShortcuts({ insideRef, onStep }: {
  /** Any element inside the conversation panel. */
  insideRef: RefObject<Element | null>;
  onStep: (direction: 'previous' | 'next') => void;
}) {
  const onStepRef = useRef(onStep);
  // Refs may not be written during render (Rules of React); sync after commit instead.
  useEffect(() => {
    onStepRef.current = onStep;
  });
  const when = (event: KeyboardEvent) => isShortcutTargetPanel(insideRef.current?.closest('[data-conversation-panel]') ?? null, event);

  const previousDef: ShortcutDef = {
    id: 'conversation.previous-message',
    keys: PREVIOUS_MESSAGE_KEYS,
    scope: 'global',
    label: 'Previous message',
    group: 'Conversation',
    when,
    run: () => onStepRef.current('previous'),
  };
  const nextDef: ShortcutDef = {
    id: 'conversation.next-message',
    keys: NEXT_MESSAGE_KEYS,
    scope: 'global',
    label: 'Next message',
    group: 'Conversation',
    when,
    run: () => onStepRef.current('next'),
  };
  useShortcut(previousDef);
  useShortcut(nextDef);
  return null;
}
