import { Info } from 'lucide-react';
import { useState } from 'react';

const CLOSED_KEY = 'overdeck:costs-made-up-closed';

function closedFor(): string | null {
  try {
    return window.localStorage.getItem(CLOSED_KEY);
  } catch {
    return null;
  }
}

/**
 * PAN-7830: the server added costs of the past from the transcripts, so the figures of those days have grown. Says it
 * until it is closed in this browser, and once more if it adds an even earlier day.
 */
export function MadeUpNotice({ since }: { since: string | null | undefined }) {
  const [closed, setClosed] = useState(closedFor);
  if (!since || closed === since) return null;
  const close = () => {
    try {
      window.localStorage.setItem(CLOSED_KEY, since);
    } catch {
      // Without storage it comes back on the next load.
    }
    setClosed(since);
  };
  const day = new Date(since).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm" role="status" data-testid="usage-made-up-notice">
      <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
      <span title="Overdeck had not recorded these Claude Code sessions. It read their figures from the transcripts.">Costs since {day} were added afterwards.</span>
      <button type="button" onClick={close} className="ml-auto shrink-0 px-1 text-xs text-muted-foreground hover:underline">Close</button>
    </div>
  );
}
