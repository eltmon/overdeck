import { Info } from 'lucide-react';
import { useState, type ReactNode } from 'react';

function closedFor(storageKey: string): string | null {
  try {
    return window.localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

/** One line that says why costs of the past have changed. It stays until it is closed in this browser, and comes back when `change` is another one. */
export function PastCostsNotice({ storageKey, change, testId, title, children }: {
  storageKey: string;
  change: string;
  testId: string;
  title: string;
  children: ReactNode;
}) {
  const [closed, setClosed] = useState(() => closedFor(storageKey));
  if (closed === change) return null;
  const close = () => {
    try {
      window.localStorage.setItem(storageKey, change);
    } catch {
      // Without storage it comes back on the next load.
    }
    setClosed(change);
  };
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm" role="status" data-testid={testId}>
      <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
      <span title={title}>{children}</span>
      <button type="button" onClick={close} className="ml-auto shrink-0 px-1 text-xs text-muted-foreground hover:underline">Close</button>
    </div>
  );
}

export const longDay = (time: string) => new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
