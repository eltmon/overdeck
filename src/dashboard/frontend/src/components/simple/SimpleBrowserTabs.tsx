/**
 * SimpleBrowserTabs — what an issue has open in Overdeck's browser, in the simple view (PAN-7797 WI-5):
 * first the sign-ins its agents wait for, then its open tabs. A tab is a link to its page on the phone
 * route, so it can open in a tab of its own; a plain click shows it over this page. An issue without tabs,
 * or a read that failed, shows nothing: the simple view reports no machinery.
 */
import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';

import { listOwnerTabs } from '../../lib/browserTabsApi';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { usePendingAgentRequestDecisions } from '../../lib/useDecisions';
import { MobileBrowserTab } from '../mobile/browser/MobileBrowserTab';
import { tabHost, tabTitle } from '../mobile/browser/mobileBrowserApi';
import { mobileBrowserPath } from '../mobile/mobileNavigation';
import { SignInRequest } from '../signIn/SignInRequest';

const S = SIMPLE_STRINGS.issue;
export const OPEN_TABS_READ_MS = 30_000;

function TabLink({ tab, onOpen }: { tab: BrowserTabSnapshot; onOpen: () => void }) {
  const host = tabHost(tab);
  const onClick = (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpen();
  };
  return (
    <a href={mobileBrowserPath(tab.tabId)} onClick={onClick} className="list-row flex min-h-9 items-center gap-3 rounded-md px-2 text-[13px] text-foreground max-sm:min-h-11">
      <span className="min-w-0 flex-1 truncate">{tabTitle(tab)}</span>
      {host && <span className="max-w-[45%] shrink-0 truncate font-mono-ui text-xs text-muted-foreground">{host}</span>}
    </a>
  );
}

export function SimpleBrowserTabs({ issueId, signIns = true }: {
  issueId: string;
  /** False where the sign-ins already show above, such as the issue's top band. */
  signIns?: boolean;
}) {
  const id = issueId.toUpperCase();
  const { decisions } = usePendingAgentRequestDecisions();
  const tabs = useQuery({
    queryKey: ['simple-issue-browser-tabs', id],
    queryFn: () => listOwnerTabs({ kind: 'issue', issueId: id }),
    refetchInterval: OPEN_TABS_READ_MS,
    retry: false,
  });
  const [openTabId, setOpenTabId] = useState<string | null>(null);
  const closeTab = () => {
    setOpenTabId(null);
    void tabs.refetch();
  };

  const open = tabs.isError ? [] : tabs.data ?? [];
  return (
    <>
      {signIns && decisions.map(({ id: key, label, agentRequest }) =>
        agentRequest?.kind === 'sign-in' && agentRequest.issueId?.toUpperCase() === id ? (
          <section key={key} aria-label={label} className="mt-4 rounded-[var(--radius-sm)] border badge-border-warning badge-bg-warning px-3.5 py-3">
            <h2 className="mb-1 text-[13px] font-medium text-foreground">{label}</h2>
            <SignInRequest group={agentRequest} />
          </section>
        ) : null,
      )}
      {open.length > 0 && (
        <section aria-label={S.browserTabsTitle} className="mt-4">
          <h2 className="px-2 text-xs font-medium text-muted-foreground">{S.browserTabsTitle}</h2>
          <ul className="mt-1">
            {open.map((tab) => <li key={tab.tabId}><TabLink tab={tab} onOpen={() => setOpenTabId(tab.tabId)} /></li>)}
          </ul>
        </section>
      )}
      {openTabId !== null && createPortal(
        <div role="dialog" aria-modal="true" aria-label={S.browserTabLabel} className="fixed inset-0 z-50 bg-background">
          <MobileBrowserTab key={openTabId} tabId={openTabId} onBack={closeTab} allowFloat={false} />
        </div>,
        document.body,
      )}
    </>
  );
}
