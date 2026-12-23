import type { ReactElement } from 'react';

/** Another file, opened in the viewer with Open file: its name and the document it held. */
export interface PlanCopy {
  name: string;
  base: unknown;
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
  onClose?: () => void;
  /** The edited document after each change, or null when it has no edits. `copy` is set for another file's document. */
  onDraft?: (doc: unknown | null, copy?: PlanCopy) => void;
  onSave?: (doc: unknown) => Promise<void>;
}): ReactElement;
