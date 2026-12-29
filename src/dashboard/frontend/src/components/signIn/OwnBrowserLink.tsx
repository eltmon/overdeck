/**
 * OwnBrowserLink — the one button that opens a page an agent named in the person's own browser, where
 * they are signed in (PAN-7838 WI-3). In a browser it is a plain link to a new tab. The phone app and the
 * desktop app hand the address to the system browser instead: a link in their web view has no sure way
 * out. Never `routeBrowserLink` here, because that opens Overdeck's browser.
 */
import type { MouseEvent } from 'react';

import { targetHostLabel } from '../../lib/needsYouTarget';
import { usePhoneCapabilities } from '../mobile/phoneCapabilities';

export function OwnBrowserLink({ url }: { url: string }) {
  const openExternal = usePhoneCapabilities()?.openExternal;
  const open = (event: MouseEvent) => {
    const bridge = window.overdeckBridge;
    if (!openExternal && !bridge) return;
    event.preventDefault();
    if (openExternal) void openExternal(url);
    else void bridge?.openExternal(url);
  };
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={url}
      onClick={open}
      className="inline-flex min-h-8 max-w-full items-center self-start break-all rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 max-sm:min-h-touch max-sm:px-4 max-sm:text-sm"
    >
      {targetHostLabel(url)}
    </a>
  );
}
