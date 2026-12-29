import type { ReactElement, ReactNode } from 'react';

/** Another file, opened in the viewer with Open file: its name and the document it held. */
export interface PlanCopy {
  name: string;
  base: unknown;
}

/** What the viewer shows: the page, the current item as a path into the document, and the map's zoom. */
export interface PlanPlace {
  page: 'plan' | 'behavior' | 'decisions' | 'map' | 'readiness' | 'item';
  path: string[];
  zoom: 'fit' | number;
}

export function DocumentViewer(props: {
  /** The saved document. */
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
  /** Where to open, before `initialPage`. An item that is not in the document is ignored. */
  place?: PlanPlace;
  onClose?: () => void;
  /** Shows the "Open in its own window" button. The host opens the window, or refuses when `modified`. */
  onOpenWindow?: (place: PlanPlace, modified: boolean) => void;
  /** The edited document after each change, or null when it has no edits. `copy` is set for another file's document. */
  onDraft?: (doc: unknown | null, copy?: PlanCopy) => void;
  onSave?: (doc: unknown) => Promise<void>;
  /** Live status by item or criterion ID. Shown instead of the file's, never exported or saved. */
  statuses?: Record<string, string>;
  /** The longest chain of open items, by ID. Shown on the Readiness page. */
  criticalPath?: string[];
  /** Formats narratives, summaries, rationales and references. Without it, a document stays inert text. */
  rich?: { text(value: string): ReactNode; link(uri: string, label: string): ReactNode };
  /** The plan's inspection policy, which the host saves by itself, also for a read-only document. */
  inspection?: {
    value: 'auto' | 'never' | 'fast' | 'deep';
    disabled: boolean;
    note?: string;
    onChange(value: 'auto' | 'never' | 'fast' | 'deep'): void;
  };
  /** The page the viewer opens on. Default: the first work item. */
  initialPage?: 'item' | 'plan' | 'map' | 'readiness';
  /**
   * Show a new `initial` (or `draft`, when read-only) in place, on the page the user is on. An editor
   * keeps unsaved edits instead. The host must pass the same object while the plan did not change.
   */
  follow?: boolean;
  /** The host keeps the draft, so closing never asks whether to discard it. */
  keepsDraft?: boolean;
}): ReactElement;
