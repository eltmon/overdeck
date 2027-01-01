/**
 * PAN-8200 WI-3: the bots on a phone, at `/m/bots` in a browser and in the phone app. See docs/managed-bots/surfaces.md.
 *
 * They are the pages of `/bots`, so a phone shows and may do what the server lets it, and nothing is decided in a second place. This module
 * holds what only a phone needs:
 *
 * - After a pause in the pocket or without a network, everything is read again. Until then nothing can be decided (`useMayDecide`).
 * - A link leads to the phone's own page. What only the computer has is named, and the phone stays where it is.
 * - A file goes to the share sheet of the phone app, which has no folder for downloads.
 *
 * The address names no computer. The phone app opens it for the computer that is on the screen, or that sent the notification.
 */
import { type MouseEvent, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { phoneIssueSheetPath } from '@overdeck/contracts';

import { isWriteBlockedPhase, useConnectionPhase } from '../../lib/connectionState';
import { issueOfAddress } from '../../lib/openIssue';
import { navigateMobilePath } from '../mobile/mobileNavigation';
import { machineLabelOf, openExternalUrl, usePhoneCapabilities } from '../mobile/phoneCapabilities';
import { BotsPage } from './BotsPage';
import { readDecisionsAgain } from './managedBotAuthorityApi';
import { phoneBotsPath } from './managedBotChatsApi';
import { isBotQuery } from './surfaces-find';

/** Where a link of these pages leads on a phone. */
export type PhoneLinkTarget =
  | { readonly kind: 'phone'; readonly path: string }
  | { readonly kind: 'file'; readonly url: string; readonly name: string }
  | { readonly kind: 'outside'; readonly url: string }
  /** A page that only the dashboard on the computer has. */
  | { readonly kind: 'computer' };

export function phoneTargetOf(link: Pick<HTMLAnchorElement, 'href' | 'download'>, origin: string): PhoneLinkTarget {
  const url = new URL(link.href, origin);
  if (url.origin !== origin) return { kind: 'outside', url: url.href };
  const path = url.pathname + url.search;
  if (url.pathname.startsWith('/api/')) return { kind: 'file', url: path, name: link.download || 'file' };
  if (url.pathname === '/bots') return { kind: 'phone', path: phoneBotsPath(path) };
  const issue = issueOfAddress(path);
  if (issue) return { kind: 'phone', path: phoneIssueSheetPath(issue.issueId) };
  return url.pathname === '/m' || url.pathname.startsWith('/m/') ? { kind: 'phone', path } : { kind: 'computer' };
}

/** Reads the bots again when the phone comes back, and lets nobody decide about what it showed before. */
function useReadAgainOnReturn(): void {
  const queryClient = useQueryClient();
  const isAway = isWriteBlockedPhase(useConnectionPhase());
  const wasAway = useRef(isAway);
  const [readAgain] = useState(() => () => {
    readDecisionsAgain();
    void queryClient.invalidateQueries({ predicate: isBotQuery });
  });
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') readAgain(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', readAgain);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', readAgain);
    };
  }, [readAgain]);
  useEffect(() => {
    if (wasAway.current && !isAway) readAgain();
    wasAway.current = isAway;
  }, [isAway, readAgain]);
}

/** The pages are made for a mouse too, which needs no high controls. */
const TOUCH = '[&_button:not([role=switch])]:min-h-11 [&_select]:min-h-11 [&_input:not([type=checkbox]):not([type=radio]):not([type=file])]:min-h-11';

export default function PhoneManagedBotSurfaces() {
  const capabilities = usePhoneCapabilities();
  const [notice, setNotice] = useState<string | null>(null);
  useReadAgainOnReturn();

  async function share(url: string, name: string): Promise<void> {
    const response = await fetch(url).catch(() => null);
    if (!response?.ok) return setNotice(`${name} could not be loaded.`);
    const data = await response.blob();
    await capabilities?.shareFile?.({ name, mime: data.type, data }).catch(() => setNotice(`${name} could not be handed to the phone.`));
  }

  /** Before the handlers of the pages, which know the addresses of the computer only. */
  const onLink = (event: MouseEvent<HTMLElement>) => {
    const link = event.target instanceof Element ? event.target.closest('a') : null;
    if (!link?.getAttribute('href') || event.button !== 0) return;
    const target = phoneTargetOf(link, window.location.origin);
    // A browser can do these two by itself.
    if ((target.kind === 'file' && !capabilities?.shareFile) || (target.kind === 'outside' && !capabilities?.openExternal)) return setNotice(null);
    event.preventDefault();
    event.stopPropagation();
    setNotice(target.kind === 'computer' ? `${link.textContent?.trim() || 'This page'}: only the dashboard on the computer has this page. Open it on ${machineLabelOf(capabilities)}.` : null);
    if (target.kind === 'phone') navigateMobilePath(target.path);
    else if (target.kind === 'file') void share(target.url, target.name);
    else if (target.kind === 'outside') openExternalUrl(capabilities, target.url);
  };

  return (
    <div data-testid="phone-bots" className={`flex h-full min-h-0 flex-col bg-background ${TOUCH}`} onClickCapture={onLink}>
      <p role="status" data-testid="phone-bots-notice" className="shrink-0 break-words border-b border-border px-4 py-2 text-sm text-foreground empty:hidden">{notice}</p>
      <div className="min-h-0 flex-1"><BotsPage /></div>
    </div>
  );
}

export { PhoneManagedBotSurfaces };
