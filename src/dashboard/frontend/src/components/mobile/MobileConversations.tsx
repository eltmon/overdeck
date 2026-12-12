/**
 * MobileConversations — the phone conversation list and view (PAN-2355 FR-5, D-14, D-15).
 *
 * The list reads `GET /api/conversations`, newest activity first, archived rows
 * hidden. A local id or name is read from `GET /api/conversations/:id`; a linked
 * name `@<machine>/<name>` is taken from the merged list (PAN-4871), because the
 * proxied single-row read returns the owner's own row. The view then mounts
 * `ConversationPanel` exactly as the standalone popout does. `ConversationPanel.tsx`
 * is never edited for the phone; layout fixes go in this wrapper's classes only.
 *
 * PAN-5045: rows are grouped by project with the desktop's resolver
 * (`groupMobileConversations`), one collapsible section per registered
 * project plus a trailing "No project" group. Every group starts collapsed;
 * the set of expanded project keys lives in localStorage under
 * `pan-mobile-expanded-projects`.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Plus } from 'lucide-react';
import { parseLinkedConversationName } from '@overdeck/contracts';
import { ConversationPanel } from '../chat/ConversationPanel';
import { MOBILE_ROW_AGE_CLASS, MOBILE_ROW_CLASS, MOBILE_ROW_META_CLASS, MOBILE_ROW_TITLE_CLASS, MobileEmptyState } from './brand';
import type { Conversation } from '../CommandDeck/ConversationList';
import type { RegisteredProjectLite } from '../CommandDeck/projectsData';
import { fetchWithTimeout } from '../../lib/apiFetch';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { conversationRouteKey, findLinkedConversationRow } from '../../lib/linkedConversation';
import { groupMobileConversations, readExpandedProjects, recencyAt, writeExpandedProjects } from './conversationGroups';
import { ConversationBrowserButton } from './browser/MobileBrowserEntry';

type ConversationRow = Conversation & { archivedAt?: string | null };

async function fetchConversationList(): Promise<ConversationRow[]> {
  const res = await fetchWithTimeout('/api/conversations');
  if (!res.ok) throw new Error(`Failed to load conversations: ${res.status}`);
  const rows = (await res.json()) as unknown;
  return Array.isArray(rows) ? (rows as ConversationRow[]) : [];
}

async function fetchProjectList(): Promise<RegisteredProjectLite[]> {
  const res = await fetchWithTimeout('/api/registered-projects');
  if (!res.ok) throw new Error(`Failed to load registered projects: ${res.status}`);
  const body = (await res.json()) as unknown;
  if (!Array.isArray(body)) throw new Error('Failed to load registered projects: not an array');
  return body as RegisteredProjectLite[];
}

/** Starts a conversation in `projectKey` with the machine's default model/harness. */
async function createProjectConversation(projectKey: string): Promise<Conversation> {
  const res = await fetchWithTimeout('/api/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error || `Failed to start a conversation: ${res.status}`);
  }
  return (await res.json()) as Conversation;
}

function ConversationListView({ onOpen }: { onOpen: (id: string) => void }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['mobile-conversations'],
    queryFn: fetchConversationList,
    refetchInterval: 15_000,
  });
  const projectsQuery = useQuery({
    queryKey: ['mobile-registered-projects'],
    queryFn: fetchProjectList,
    staleTime: 60_000,
  });
  const [expanded, setExpanded] = useState(readExpandedProjects);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ key: string; message: string } | null>(null);
  const queryClient = useQueryClient();
  const createMutation = useMutation({ mutationFn: createProjectConversation });

  if (isLoading || projectsQuery.isLoading) return <p className="px-4 py-6 text-sm text-muted-foreground">Loading conversations…</p>;
  if (isError) return <p className="px-4 py-6 text-sm text-muted-foreground">Couldn’t load conversations.</p>;

  const groups = groupMobileConversations(data ?? [], projectsQuery.isError ? null : projectsQuery.data ?? []);
  if (groups.length === 0) {
    return <MobileEmptyState title="No conversations." detail="Conversations you start on any machine show up here." />;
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

  function handleCreate(key: string) {
    setFailed(null);
    setPendingKey(key);
    createMutation.mutate(key, {
      onSuccess: async (created) => {
        setPendingKey(null);
        await queryClient.invalidateQueries({ queryKey: ['mobile-conversations'] });
        onOpen(conversationRouteKey(created));
      },
      onError: (error) => {
        setPendingKey(null);
        setFailed({ key, message: error instanceof Error ? error.message : String(error) });
      },
    });
  }

  const now = new Date();
  return (
    <div role="region" aria-label="Conversations" className="divide-y divide-border">
      {groups.map((group) => {
        const isOpen = expanded.has(group.key);
        const listId = `mobile-conversation-group-${group.key}`;
        return (
          <section key={group.key}>
            <div className="flex min-h-11 items-center gap-2 px-4">
              <button
                type="button"
                aria-expanded={isOpen}
                aria-controls={listId}
                onClick={() => toggle(group.key)}
                className="flex min-h-11 flex-1 items-center gap-2 text-left"
              >
                <ChevronRight
                  aria-hidden
                  className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${isOpen ? 'rotate-90' : ''}`}
                />
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{group.label}</span>
                <span className={MOBILE_ROW_AGE_CLASS}>{group.rows.length}</span>
              </button>
              {group.canCreate ? (
                <button
                  type="button"
                  aria-label={`New conversation in ${group.label}`}
                  disabled={pendingKey === group.key}
                  onClick={() => handleCreate(group.key)}
                  className="-mr-2 flex min-h-11 min-w-11 items-center justify-center text-foreground disabled:opacity-50"
                >
                  <Plus className="h-5 w-5" aria-hidden />
                </button>
              ) : null}
            </div>
            {failed?.key === group.key ? (
              <p role="alert" className="px-4 pb-2 text-xs text-destructive">Couldn’t start a conversation: {failed.message}</p>
            ) : null}
            {isOpen ? (
              group.rows.length === 0 ? (
                <p id={listId} className="px-4 py-3 text-sm text-muted-foreground">No conversations in this project.</p>
              ) : (
                <ul id={listId} aria-label={group.label} className="divide-y divide-border">
                  {group.rows.map((c) => (
                    <li key={c.id}>
                      <button
                        type="button"
                        onClick={() => onOpen(conversationRouteKey(c))}
                        className={MOBILE_ROW_CLASS}
                      >
                        <span className="min-w-0">
                          <span className={MOBILE_ROW_TITLE_CLASS}>{c.title?.trim() || c.name}</span>
                          {c.issueId ? <span className={MOBILE_ROW_META_CLASS}>{c.issueId}</span> : null}
                        </span>
                        <span className={MOBILE_ROW_AGE_CLASS}>{formatRelativeTime(recencyAt(c), now)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

function ConversationView({ conversationId, onBack }: { conversationId: string; onBack: () => void }) {
  const { data: conversation, isLoading, isError } = useQuery({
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

  return (
    <div className="flex h-full flex-col bg-background">
      <header className="flex min-h-11 items-center gap-2 border-b border-border px-2 pt-[env(safe-area-inset-top)]">
        <button type="button" onClick={onBack} className="min-h-11 min-w-11 px-2 text-sm font-medium text-foreground">
          Back
        </button>
        <h2 className="min-w-0 truncate text-sm font-medium text-foreground">
          {conversation ? conversation.title?.trim() || conversation.name : 'Conversation'}
        </h2>
        {/* PAN-6051 D-4: this conversation's browser tabs. A linked conversation's tabs live on its machine. */}
        {conversation && !parseLinkedConversationName(conversationId) && (
          <div className="ml-auto">
            <ConversationBrowserButton name={conversation.name} />
          </div>
        )}
      </header>
      {/* The desktop header row is one line; at phone width its actions would run
          off-screen, so let the row and its action group wrap (D-14: the panel
          itself is never edited). */}
      <div className="min-h-0 flex-1 overflow-hidden pb-[env(safe-area-inset-bottom)] [&_[class*=conversationHeaderPrimary]]:flex-wrap [&_[class*=conversationHeaderActions]]:flex-wrap">
        {isLoading && conversation === undefined ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">Loading conversation…</p>
        ) : isError || conversation === undefined ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            Couldn’t load this conversation. It may have been archived or deleted.
          </p>
        ) : (
          <ConversationPanel conversation={conversation} viewMode="conversation" onArchived={onBack} noTerminal />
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
