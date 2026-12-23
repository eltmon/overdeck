import type { ReactElement } from 'react';

export function DocumentViewer(props: {
  /** The saved document. */
  initial: unknown;
  /** Unsaved edits to restore over `initial`. */
  draft?: unknown;
  filename: string;
  modeLabel: string;
  readOnly?: boolean;
  onClose?: () => void;
  /** The edited document after each change, or null when it matches the saved one. */
  onDraft?: (doc: unknown | null) => void;
  onSave?: (doc: unknown) => Promise<void>;
}): ReactElement;
