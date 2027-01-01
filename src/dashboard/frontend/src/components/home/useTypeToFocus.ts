/**
 * PAN-4280 (WI-10, FR-4) — "type and go": a printable key pressed anywhere on
 * the page body is handed to the Home composer. Registered on the capture
 * phase so it runs before App.tsx's bubble-phase global shortcuts (the 'g'
 * lens chord, '/' for search) can claim the key — capture always precedes
 * bubble regardless of listener registration order, unlike two same-phase
 * listeners on the same node.
 *
 * PAN-6032 (D-11): the hook takes a callback, `onType(char)`, and keeps only
 * the guards (printable key, no Ctrl/Meta/Alt, nothing focused, no open
 * dialog). The caller focuses its editor and inserts the character itself.
 * When `onType` returns true the hook stops the event outright, because moving
 * focus alone does not un-claim a keydown a same-tick sibling listener already
 * consumed; when it returns false the event is left alone. The latest `onType`
 * is read through a ref, so the listener registers once.
 *
 * While single-key shortcuts are off, a letter does nothing here (PAN-8431).
 */
import { useEffect, useLayoutEffect, useRef } from 'react';
import { singleKeysOn } from '../../lib/shortcuts/singleKeys';

export function useTypeToFocus(onType: (char: string) => boolean) {
  const onTypeRef = useRef(onType);
  useLayoutEffect(() => {
    onTypeRef.current = onType;
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key.length !== 1) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (!singleKeysOn()) return;
      // The rest of a held key that answered the last question of Home is no text (PAN-8037).
      if (e.repeat) return;
      const active = document.activeElement;
      if (active !== document.body && active !== null) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (!onTypeRef.current(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    document.addEventListener('keydown', onKeyDown, { capture: true });
    return () => document.removeEventListener('keydown', onKeyDown, { capture: true });
  }, []);
}
