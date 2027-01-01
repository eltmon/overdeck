/**
 * MobileConversations — the phone conversation list and view (PAN-2355 FR-5, D-14, D-15).
 *
 * The list reads `GET /api/conversations`, newest activity first, archived rows
 * hidden. A local id or name is read from `GET /api/conversations/:id`; a linked
 * name `@<machine>/<name>` is taken from the merged list (PAN-4871), because the
 * proxied single-row read returns the owner's own row. The view then mounts
 * `ConversationPanel` as the standalone popout does, with the phone's own header
 * (`renderHeader`, PAN-8340); layout fixes go in this wrapper's classes only.
 *
 * PAN-5045: rows are grouped by project with the desktop's resolver
 * (`groupMobileConversations`), one collapsible section per registered
 * project plus a trailing "No project" group. Every group starts collapsed;
 * the set of expanded project keys lives in localStorage under
 * `pan-mobile-expanded-projects`.
 */
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Plus } from 'lucide-react';
import { parseLinkedConversationName } from '@overdeck/contracts';
import { ConversationPanel } from '../chat/ConversationPanel';
import { ConversationHeadingLevel } from '../chat/headingLevels';
import { MOBILE_ROW_AGE_CLASS } from './brand';
import type { Conversation } from '../CommandDeck/ConversationList';
import { fetchWithTimeout } from '../../lib/apiFetch';
import { findLinkedConversationRow } from '../../lib/linkedConversation';
import { useConnectionBreakFeed } from '../../lib/useConnectionBreak';
import { groupMobileConversations, readExpandedProjects, writeExpandedProjects } from './conversationGroups';
import { fetchConversationList, mobileConversationsQuery } from './mobileConversationList';
import { fetchMobileProjects, MOBILE_PROJECTS_QUERY_KEY } from './mobileProjects';
import { MobileConversationThreads } from './MobileConversationThreads';
import { MobileTokenRate } from './MobileTokenRate';
import './phoneConversation.css';
import { PhoneBackHeader, phoneListPhase, PhoneListState } from './PhonePrimitives';
import { PhoneConversationHeader } from './PhoneConversationHeader';
import { phoneSlotKey } from './phoneActions';
import { machineKeyOf, usePhoneCapabilities } from './phoneCapabilities';
import { PhoneStartNotice, usePhoneStart } from './phoneStart';
import { useThreadOpenState } from '../CommandDeck/useThreadOpenState';
import { useArchivedChildren } from '../CommandDeck/useArchivedChildren';
import { showsUnread } from '../CommandDeck/conversation-tree';
import { UnreadMark } from '../CommandDeck/UnreadMark';

function ConversationListView({ onOpen }: { onOpen: (id: string) => void }) {
  useConnectionBreakFeed(); // PAN-7651: the rows show what it publishes
  const query = useQuery(mobileConversationsQuery);
  const { data } = query;
  const projectsQuery = useQuery({
    queryKey: MOBILE_PROJECTS_QUERY_KEY,
    queryFn: fetchMobileProjects,
    staleTime: 60_000,
  });
  const [expanded, setExpanded] = useState(readExpandedProjects);
  const { start, isHeld } = usePhoneStart(onOpen);
  // PAN-7110 WI-12: the desktop's open state and archived read draw the same threads here.
  const openState = useThreadOpenState();
  const archived = useArchivedChildren((data ?? [])
    .filter((row) => openState.archivedOpen.has(row.name) && (row.archivedChildCount ?? 0) > 0)
    .map((row) => ({ name: row.name, archivedChildCount: row.archivedChildCount ?? 0 })));

  const groups = groupMobileConversations(data ?? [], projectsQuery.isError ? null : projectsQuery.data ?? []);
  // The projects alone are no list: their groups would say that no conversation exists.
  const phase = projectsQuery.isLoading ? 'loading' : phoneListPhase(query, data === undefined ? 0 : groups.length);
  if (phase !== 'ready') {
    return (
      <PhoneListState
        phase={phase}
        loading="Loading conversations…"
        empty={{ title: 'No conversations.', detail: 'Conversations you start on any machine show up here.' }}
        error={{ title: 'Couldn’t load conversations.' }}
        retry="Load the conversations again"
        retrying={query.isFetching}
        onRetry={() => void query.refetch()}
      />
    );
  }

  function toggle(key: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeExpandedProjects(next);
      return next;
    });
  }

  const now = new Date();
  return (
    <>
    <MobileTokenRate rows={data ?? []} />
    <div role="region" aria-label="Conversations" className="divide-y divide-border">
      {groups.map((group) => {
        const isOpen = expanded.has(group.key);
        const listId = `mobile-conversation-group-${group.key}`;
        return (
          <section key={group.key}>
            <div className="flex min-h-touch items-center gap-2 px-4">
              <button
                type="button"
                aria-expanded={isOpen}
                aria-controls={listId}
                onClick={() => toggle(group.key)}
                className="flex min-h-touch flex-1 items-center gap-2 text-left"
              >
                <ChevronRight
                  aria-hidden
                  className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${isOpen ? 'rotate-90' : ''}`}
                />
                {!isOpen && group.rows.some(showsUnread) && <UnreadMark inside />}
                <span className="min-w-0 flex-1 break-words text-sm font-medium text-foreground">{group.label}</span>
                <span className={MOBILE_ROW_AGE_CLASS}>{group.rows.length}</span>
              </button>
              {group.canCreate ? (
                <button
                  type="button"
                  aria-label={`New conversation in ${group.label}`}
                  disabled={isHeld(group.key)}
                  onClick={() => void start(group.key)}
                  className="-mr-2 flex min-h-touch min-w-touch items-center justify-center text-foreground disabled:opacity-50"
                >
                  <Plus className="h-5 w-5" aria-hidden />
                </button>
              ) : null}
            </div>
            <PhoneStartNotice projectKey={group.key} onOpen={onOpen} />
            {isOpen ? (
              group.rows.length === 0 ? (
                <p id={listId} className="px-4 py-3 text-sm text-muted-foreground">No conversations in this project.</p>
              ) : (
                <MobileConversationThreads
                  rows={group.rows}
                  openState={openState}
                  archivedChildren={archived.children}
                  onRetryArchived={archived.retry}
                  onOpen={onOpen}
                  now={now}
                  label={group.label}
                  listId={listId}
                />
              )
            ) : null}
          </section>
        );
      })}
    </div>
    </>
  );
}

/** Below this height, the header, a notice of the panel and a long draft do not fit above each other. */
const SHORT_PAGE_PX = 520;

/** Whether little height is left for the page. The composer is kept in view whenever that height changes. */
function useShortPage(loaded: boolean) {
  const page = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [short, setShort] = useState(false);
  const showComposer = () => {
    const scroller = panel.current;
    const active = document.activeElement;
    // Somebody who types into another field of the panel needs that field.
    if (!scroller || (scroller.contains(active) && !active?.closest('[data-composer-editor]'))) return;
    scroller.scrollTop = scroller.scrollHeight;
  };
  const onResize = useEffectEvent(() => {
    setShort((page.current?.clientHeight ?? SHORT_PAGE_PX) < SHORT_PAGE_PX);
    showComposer();
  });
  useEffect(() => {
    if (!page.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => onResize());
    observer.observe(page.current);
    return () => observer.disconnect();
  }, []);
  const onLayout = useEffectEvent(showComposer);
  useLayoutEffect(() => onLayout(), [short, loaded]);
  return { page, panel, short, showComposer };
}

function ConversationView({ conversationId, onBack }: { conversationId: string; onBack: () => void }) {
  const { data: conversation, isLoading, isError, isFetching, refetch } = useQuery({
    queryKey: ['mobile-conversation', conversationId],
    queryFn: async () => {
      // PAN-4871: a linked key opens the merged list's viewer-shaped row, as the
      // desktop does. The proxied single-row read returns the owner's local row,
      // whose local name would subscribe on this machine and never load.
      if (parseLinkedConversationName(conversationId)) {
        const row = findLinkedConversationRow(await fetchConversationList(), conversationId);
        if (!row) throw new Error(`No linked conversation ${conversationId}`);
        return row as Conversation;
      }
      const res = await fetchWithTimeout(`/api/conversations/${encodeURIComponent(conversationId)}`);
      if (!res.ok) throw new Error(`Failed to load conversation: ${res.status}`);
      return (await res.json()) as Conversation;
    },
    // Same cadence as the standalone popout; EventRouter streams the rest.
    refetchInterval: 5000,
  });

  const state = {
    loading: 'Loading conversation…',
    error: { title: 'Couldn’t load this conversation.', detail: 'It may have been archived or deleted.' },
    retry: 'Load the conversation again',
    retrying: isFetching,
    onRetry: () => void refetch(),
  };
  const { page, panel, short, showComposer } = useShortPage(conversation !== undefined);
  const machine = machineKeyOf(usePhoneCapabilities());
  const [slot, setSlot] = useState<HTMLElement | null>(null);

  return (
    <div ref={page} data-short={short || undefined} className="phone-conversation flex h-full flex-col bg-background">
      {(isError || conversation === undefined) && <PhoneBackHeader title={conversation?.title?.trim() || conversation?.name || 'Conversation'} onBack={onBack} />}
      {/* The bar of the conversation comes here, above the part that scrolls. */}
      <div ref={setSlot} className="contents" />
      <div ref={panel} onFocus={showComposer} className="phone-conversation-panel min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]">
        {isLoading && !isError && conversation === undefined ? (
          <PhoneListState {...state} phase="loading" />
        ) : isError || conversation === undefined ? (
          <PhoneListState {...state} phase="error" />
        ) : (
          <ConversationHeadingLevel.Provider value={1}>
          <ConversationPanel
            conversation={conversation}
            viewMode="conversation"
            onArchived={onBack}
            noTerminal
            renderHeader={(header, about) => slot && (
              // Keyed, so that an open sheet never stays for another chat.
              <PhoneConversationHeader
                key={phoneSlotKey(machine, { kind: 'conversation', id: conversation.name })}
                header={header}
                about={about}
                slot={slot}
                onBack={onBack}
              />
            )}
          />
          </ConversationHeadingLevel.Provider>
        )}
      </div>
    </div>
  );
}

export function MobileConversations({ conversationId, onOpen, onBack }: {
  conversationId: string | null;
  onOpen: (id: string) => void;
  onBack: () => void;
}) {
  if (conversationId !== null) return <ConversationView conversationId={conversationId} onBack={onBack} />;
  return <ConversationListView onOpen={onOpen} />;
}
