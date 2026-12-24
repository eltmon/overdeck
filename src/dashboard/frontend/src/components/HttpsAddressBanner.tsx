import { useQuery } from '@tanstack/react-query';
import { Gauge } from 'lucide-react';
import { useState } from 'react';

const DISMISSED_KEY = 'overdeck:https-address-dismissed';

/** The page runs on this machine's plain HTTP address, in a browser. The desktop app has no address bar to move. */
function onLocalHttpPage(location: Location): boolean {
  return location.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
    && window.overdeckBridge?.isDesktopApp?.() !== true;
}

function wasDismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * The machine's HTTPS address, once this browser has reached it. The request
 * fails when Traefik is down or the browser does not trust the certificate, so
 * the banner never points at an address that does not open.
 */
export async function fetchReachableHttpsAddress(): Promise<string | null> {
  const response = await fetch('/api/health');
  const { secureUrl } = await response.json() as { secureUrl?: string | null };
  if (!secureUrl) return null;
  try {
    await fetch(`${secureUrl}/api/health`, { mode: 'no-cors', cache: 'no-store', credentials: 'omit' });
    return secureUrl;
  } catch {
    return null;
  }
}

/**
 * PAN-7164: a browser opens at most six connections to `http://localhost:3011`,
 * for all tabs together. `https://overdeck.localhost` uses HTTP/2 and has no
 * such limit, so the page offers it where it works.
 */
export function HttpsAddressBanner() {
  const [dismissed, setDismissed] = useState(wasDismissed);
  const offered = !dismissed && onLocalHttpPage(window.location);
  const { data: secureUrl } = useQuery({
    queryKey: ['https-address'],
    queryFn: fetchReachableHttpsAddress,
    enabled: offered,
    staleTime: Infinity,
    retry: false,
  });
  if (!offered || !secureUrl) return null;

  const { pathname, search, hash } = window.location;
  const dismiss = () => {
    try {
      window.localStorage.setItem(DISMISSED_KEY, '1');
    } catch {
      // Without storage it comes back on the next load.
    }
    setDismissed(true);
  };
  return (
    <div className="bg-primary/10 flex flex-1 items-center gap-2 px-4 py-1.5" data-testid="https-address-banner">
      <Gauge className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
      <p
        className="flex-1 truncate text-xs text-primary"
        title={`At this address the browser shares six connections between all Overdeck tabs, so a busy tab can slow down the others. ${secureUrl} has no such limit. Unsent drafts and view settings stay at this address.`}
      >
        <span className="font-medium">Many tabs open?</span> Overdeck is faster at {secureUrl.replace('https://', '')}
      </p>
      <a
        href={`${secureUrl}${pathname}${search}${hash}`}
        className="shrink-0 rounded-md border border-primary/40 px-2.5 py-0.5 text-xs font-medium text-primary transition-colors hover:bg-primary/20"
      >
        Open it there
      </a>
      <button type="button" onClick={dismiss} className="shrink-0 px-1 text-xs text-primary hover:underline">
        Dismiss
      </button>
    </div>
  );
}
