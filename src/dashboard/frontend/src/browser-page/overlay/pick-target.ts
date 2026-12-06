// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/PickTarget.ts @ 0ac6e29b50
// upstream: apps/desktop/src/preview/PickPreload.ts @ 0ac6e29b50
//
// PAN-6040 (browser P4, WI-5): which page element is under a viewport point.
// `pickElementAtPoint` is t3code's PickTarget.ts verbatim; `pickFromPoint`
// is PickPreload.ts's, adapted to take the document and the overlay test.

interface PickScope<E> {
  elementsFromPoint(x: number, y: number): ReadonlyArray<E>;
  contains(node: NoInfer<E>): boolean;
}

// Document hit-testing retargets shadow content to its host, so descend into open roots.
// ShadowRoot.elementsFromPoint still lists the host and the rest of the page (the overlay
// too), so only the root's own elements count. Closed roots expose no shadowRoot.
export function pickElementAtPoint<E extends { readonly shadowRoot: PickScope<E> | null }>(
  scope: PickScope<E>,
  x: number,
  y: number,
  isExcluded: (element: E) => boolean,
): E | null {
  for (const candidate of scope.elementsFromPoint(x, y)) {
    if (!scope.contains(candidate) || isExcluded(candidate)) continue;
    const inner =
      candidate.shadowRoot && pickElementAtPoint(candidate.shadowRoot, x, y, isExcluded);
    return inner ?? candidate;
  }
  return null;
}

/** The page element under (`clientX`, `clientY`), never the overlay, `<html>` or `<body>`. */
export function pickFromPoint(
  doc: Document,
  clientX: number,
  clientY: number,
  isOverlayNode: (element: Element) => boolean,
): Element | null {
  return pickElementAtPoint<Element>(
    doc,
    clientX,
    clientY,
    (element) =>
      isOverlayNode(element) || element === doc.documentElement || element === doc.body,
  );
}
