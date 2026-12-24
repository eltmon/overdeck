import type { ReactElement } from 'react';

/** Another file, opened in the viewer with Open file: its name and the document it held. */
export interface PlanCopy {
  name: string;
  base: unknown;
}

/** What the viewer shows: the page, the current item as a path into the document, and the map's zoom. */
export interface PlanPlace {
  page: 'plan' | 'decisions' | 'map' | 'item';
  path: string[];
  zoom: 'fit' | number;
}

export function DocumentViewer(props: {
  /** The saved document. A read-only viewer follows a new one. */
  initial: unknown;
  /** Unsaved edits to restore over `initial`. */
  draft?: unknown;
  /** Set when `draft` edits another file the user opened over this one. It can only be exported. */
  copy?: PlanCopy;
  /** A message to show when the viewer opens. */
  notice?: string;
  filename: string;
  modeLabel: string;
  readOnly?: boolean;
  /** Where to open. An item that is not in the document is ignored. */
  place?: PlanPlace;
  onClose?: () => void;
  /** Shows the "Open in its own window" button. The host opens the window, or refuses when `modified`. */
  onOpenWindow?: (place: PlanPlace, modified: boolean) => void;
  /** The edited document after each change, or null when it has no edits. `copy` is set for another file's document. */
  onDraft?: (doc: unknown | null, copy?: PlanCopy) => void;
  onSave?: (doc: unknown) => Promise<void>;
}): ReactElement;
