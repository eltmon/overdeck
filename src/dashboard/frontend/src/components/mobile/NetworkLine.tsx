import { useId, useState } from 'react';
import { ChevronDown, CloudOff } from 'lucide-react';

import { useNetworkNotice } from '../../lib/networkStatus';

/** PAN-7408: the network state below the header of /m, which has no health dot. A tap shows the rest. */
export function NetworkLine() {
  const notice = useNetworkNotice();
  const [open, setOpen] = useState(false);
  const detailId = useId();
  if (!notice) return null;
  return (
    <div data-testid="network-line" className="shrink-0 border-b border-border px-4 text-xs text-muted-foreground">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen(!open)}
        className="flex min-h-touch w-full items-center gap-2 text-left"
      >
        <CloudOff className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">{notice.text}</span>
        <ChevronDown className={`h-4 w-4 shrink-0 ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
      </button>
      {open && <p id={detailId} className="pb-3">{notice.detail}</p>}
    </div>
  );
}
