/**
 * PAN-8037 (D-1) — the look of the row of Home that the keys act on. `useHomeKeys` sets
 * `data-selected` on the element with `data-key-row` itself, so React never renders it. The bar and the
 * background show the selection, therefore the row has no focus ring.
 */
export const SELECTED_ROW =
  'relative outline-none data-[selected]:bg-accent data-[selected]:before:absolute data-[selected]:before:inset-y-0 data-[selected]:before:left-0 data-[selected]:before:w-0.5 data-[selected]:before:bg-primary';
