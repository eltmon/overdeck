/**
 * BesideMenu — a card or a hint that belongs to an entry of the left menu
 * (PAN-7480). The menu clips and scrolls, so the card is portaled to the body
 * and stands right of the menu, its bottom edge at the entry's. While the entry
 * is not on screen (a closed drawer) the card is not either.
 */

import { useLayoutEffect, useRef, type HTMLAttributes, type RefObject } from 'react';
import { createPortal } from 'react-dom';

const GUTTER = 8;

export function BesideMenu({ anchorRef, className = '', children, ...props }: HTMLAttributes<HTMLDivElement> & {
  anchorRef: RefObject<HTMLElement | null>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const place = () => {
      const card = ref.current;
      const anchor = anchorRef.current;
      if (!card || !anchor) return;
      // happy-dom has no layout and no checkVisibility: there the anchor counts as visible.
      const visible = anchor.checkVisibility?.() ?? true;
      card.style.display = visible ? '' : 'none';
      if (!visible) return;
      const at = anchor.getBoundingClientRect();
      card.style.left = `${Math.max(0, Math.min(at.right, window.innerWidth - card.offsetWidth - GUTTER))}px`;
      card.style.top = `${Math.max(GUTTER, Math.min(at.bottom, window.innerHeight - GUTTER) - card.offsetHeight)}px`;
    };
    place();
    window.addEventListener('resize', place);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    if (anchorRef.current) observer?.observe(anchorRef.current);
    if (ref.current) observer?.observe(ref.current);
    return () => {
      window.removeEventListener('resize', place);
      observer?.disconnect();
    };
  }, [anchorRef]);
  // The gap to the menu is padding, so the pointer can cross it without leaving the card.
  return createPortal(<div {...props} ref={ref} className={`fixed z-[200] pl-2 ${className}`}>{children}</div>, document.body);
}
