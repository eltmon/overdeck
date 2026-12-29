/**
 * MobileBrowserTabs — the phone's browser tab list at `/m/browser` (PAN-6051 D-2, D-3, WI-5).
 *
 * Every owner's tabs, or one conversation's or issue's (`?conversation=` / `?issue=`), grouped as
 * Conversations, Issues and Floating, newest first. A row opens the tab full screen
 * (`/m/browser?tab=<id>`); a long press on a row offers Close tab. With no tabs the list says so
 * and offers New tab. An engine that cannot run (503 `browser_unavailable`) shows the server's
 * message and its fix command, which runs on the machine, not the phone.
 */
import type { BrowserTabOwner, BrowserTabSnapshot } from '@overdeck/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Globe, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { MobileEmptyState, MOBILE_ROW_CLASS, MOBILE_ROW_META_CLASS, MOBILE_ROW_TITLE_CLASS } from '../brand';
import { BrowserTabsApiError, closeBrowserTab, listPhoneTabs, ownerLabel, phoneTabsQueryKey, tabHost, tabTitle } from './mobileBrowserApi';

export const ROW_LONG_PRESS_MS = 500;

const GROUPS: ReadonlyArray<{ kind: BrowserTabOwner['kind']; label: string }> = [
  { kind: 'conversation', label: 'Conversations' },
  { kind: 'issue', label: 'Issues' },
  { kind: 'floating', label: 'Floating' },
];

export interface MobileBrowserTabsProps {
  /** Only this owner's tabs; null lists every owner. */
  readonly owner: BrowserTabOwner | null;
  readonly onOpen: (tabId: string) => void;
  /** Opens the new-tab sheet (WI-8). */
  readonly onNewTab?: () => void;
}

export function MobileBrowserTabs({ owner, onOpen, onNewTab }: MobileBrowserTabsProps) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: phoneTabsQueryKey(owner),
    queryFn: () => listPhoneTabs(owner),
    retry: false,
    refetchInterval: (state) => (state.state.status === 'error' ? false : 10_000),
  });
  const close = useMutation({
    mutationFn: (tabId: string) => closeBrowserTab(tabId),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['mobile-browser-tabs'] }),
  });

  const newTab = onNewTab ? (
    <button
      type="button"
      onClick={onNewTab}
      className="flex min-h-touch items-center gap-1.5 rounded-md border border-border px-3 text-sm font-medium text-foreground active:bg-muted"
    >
      <Plus className="h-4 w-4" aria-hidden />
      New tab
    </button>
  ) : null;

  if (query.isError) {
    const error = query.error;
    const body = error instanceof BrowserTabsApiError ? error.body : {};
    const fix = typeof body.fixCommand === 'string' ? body.fixCommand : null;
    return (
      <div data-component="mobile-browser-tabs" className="flex flex-col items-center gap-2 px-6 py-16 text-center">
        <p className="text-sm font-medium text-foreground">{error.message}</p>
        {fix && (
          <p className="text-xs text-muted-foreground">
            On the machine, run <code className="font-mono-ui">{fix}</code>
          </p>
        )}
      </div>
    );
  }
  if (!query.data) return <MobileEmptyState title="Loading tabs…" />;
  const tabs = query.data;
  if (tabs.length === 0) {
    return (
      <div data-component="mobile-browser-tabs" className="flex flex-col items-center gap-3 px-6 py-16 text-center">
        <p className="text-sm font-medium text-foreground">No browser tabs. Open one.</p>
        {newTab}
      </div>
    );
  }
  const newest = [...tabs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return (
    <div data-component="mobile-browser-tabs" className="flex flex-col pb-4">
      <div className="flex items-center justify-between px-4 pt-3">
        <h2 className="text-sm text-muted-foreground">{owner ? `${ownerLabel(owner)} · browser` : 'Browser tabs'}</h2>
        {newTab}
      </div>
      {GROUPS.map(({ kind, label }) => {
        const group = newest.filter((tab) => tab.owner.kind === kind);
        if (group.length === 0) return null;
        return (
          <section key={kind} aria-label={label} className="mt-3">
            <h3 className="px-4 pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</h3>
            <ul className="divide-y divide-border border-y border-border bg-card">
              {group.map((tab) => (
                <TabRow key={tab.tabId} tab={tab} onOpen={onOpen} onClose={(tabId) => close.mutate(tabId)} closing={close.isPending && close.variables === tab.tabId} />
              ))}
            </ul>
          </section>
        );
      })}
      {close.isError && <p className="px-4 pt-2 text-xs text-phone-danger">{close.error.message}</p>}
    </div>
  );
}

function TabRow({ tab, onOpen, onClose, closing }: { tab: BrowserTabSnapshot; onOpen: (tabId: string) => void; onClose: (tabId: string) => void; closing: boolean }) {
  const [actions, setActions] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressed = useRef(false);
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);
  const cancelPress = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  const host = tabHost(tab);
  const meta = [tab.owner.kind === 'floating' ? null : ownerLabel(tab.owner), host || null, tab.agent ? `Agent ${tab.agent.label}` : null]
    .filter((part) => part !== null)
    .join(' · ');
  return (
    <li>
      <button
        type="button"
        className={MOBILE_ROW_CLASS}
        style={{ WebkitTouchCallout: 'none' }}
        onPointerDown={() => {
          pressed.current = false;
          cancelPress();
          timer.current = setTimeout(() => {
            timer.current = null;
            pressed.current = true;
            setActions(true);
          }, ROW_LONG_PRESS_MS);
        }}
        onPointerUp={cancelPress}
        onPointerLeave={cancelPress}
        onPointerCancel={cancelPress}
        onContextMenu={(event) => event.preventDefault()}
        onClick={() => {
          // The click that ends a long press only opens the actions.
          if (pressed.current) {
            pressed.current = false;
            return;
          }
          onOpen(tab.tabId);
        }}
      >
        <span className="flex min-w-0 items-start gap-2">
          {tab.favicon ? (
            <img src={tab.favicon} alt="" className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <Globe className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          )}
          <span className="min-w-0">
            <span className={MOBILE_ROW_TITLE_CLASS}>{tabTitle(tab)}</span>
            {meta && <span className={MOBILE_ROW_META_CLASS}>{meta}</span>}
          </span>
        </span>
      </button>
      {actions && (
        <div className="flex justify-end gap-2 px-4 pb-3" role="group" aria-label={`Actions for ${tabTitle(tab)}`}>
          <button type="button" onClick={() => setActions(false)} className="min-h-touch rounded-md px-3 text-sm text-muted-foreground active:bg-muted">
            Cancel
          </button>
          <button
            type="button"
            disabled={closing}
            onClick={() => {
              setActions(false);
              onClose(tab.tabId);
            }}
            className="min-h-touch rounded-md border border-border px-3 text-sm font-medium text-phone-danger active:bg-muted"
          >
            Close tab
          </button>
        </div>
      )}
    </li>
  );
}
