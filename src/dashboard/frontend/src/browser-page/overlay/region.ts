// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/PickPreload.ts @ 0ac6e29b50
//
// PAN-6040 (browser P4, WI-6): which elements a Region marquee selects
// (FR-3). t3code's `selectElementsInRect` rule: elements at least 2×2 px
// whose center lies inside the marquee and that are leaves, buttons, links or
// `role=button`, smallest first, at most 20. Adaptation: it answers the
// elements and the caller adds them, so the selection's own cap applies.
import type { BrowserDesignRect } from '@overdeck/contracts';

export const MAX_MARQUEE_ELEMENTS = 20;

export function elementsInRect(
  doc: Document,
  rect: BrowserDesignRect,
  isOverlayNode: (element: Element) => boolean,
): Element[] {
  return Array.from(doc.querySelectorAll('body *'))
    .filter((element) => !isOverlayNode(element))
    .map((element) => ({ element, rect: element.getBoundingClientRect() }))
    .filter(({ rect: candidate }) => {
      if (candidate.width < 2 || candidate.height < 2) return false;
      return !(
        candidate.right < rect.x ||
        candidate.left > rect.x + rect.width ||
        candidate.bottom < rect.y ||
        candidate.top > rect.y + rect.height
      );
    })
    .filter(({ element, rect: candidate }) => {
      const centerX = candidate.left + candidate.width / 2;
      const centerY = candidate.top + candidate.height / 2;
      return (
        centerX >= rect.x &&
        centerX <= rect.x + rect.width &&
        centerY >= rect.y &&
        centerY <= rect.y + rect.height &&
        (element.children.length === 0 ||
          element instanceof HTMLButtonElement ||
          element instanceof HTMLAnchorElement ||
          element.getAttribute('role') === 'button')
      );
    })
    .sort(
      (left, right) => left.rect.width * left.rect.height - right.rect.width * right.rect.height,
    )
    .slice(0, MAX_MARQUEE_ELEMENTS)
    .map(({ element }) => element);
}
