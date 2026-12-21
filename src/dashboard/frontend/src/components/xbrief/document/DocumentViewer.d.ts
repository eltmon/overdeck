import type { ReactElement } from 'react';

export function DocumentViewer(props: {
  initial: unknown;
  filename: string;
  modeLabel: string;
  readOnly?: boolean;
  onClose?: () => void;
  onSave?: (doc: unknown) => Promise<void>;
}): ReactElement;
