/**
 * PAN-6979 · the workspace page's "Link a conversation" inline panel
 * (approved design). It lists this machine's conversations that are not yet
 * linked to the ticket, filtered by a search box, and links one through
 * PAN-6985's `PATCH /api/conversations/:name/issue` (`linkConversationToIssue`).
 * Linked-machine, vault, lane and pipeline-agent rows are never offered
 * (`canLinkConversationToIssue`). The conversation then shows in the
 * Conversations panel, matched by its issue link.
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { toast } from 'sonner';

import { compactModelName } from '../../lib/model-names';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import type { Conversation } from '../CommandDeck/ConversationList';
import { fetchConversations } from '../../lib/conversationListFetch';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import { canLinkConversationToIssue, linkConversationToIssue } from '../chat/LinkIssueDialog';
import { HARNESS_BRANDS } from '../shared/branding';

/** The conversations the panel offers: linkable, on this machine, not linked to `issueId`, matching `query`; newest first. */
export function linkCandidates(conversations: readonly Conversation[], issueId: string, query: string): Conversation[] {
  const wanted = query.trim().toLowerCase();
  const issue = issueId.toUpperCase();
  return conversations
    .filter((row) => canLinkConversationToIssue(row) && row.issueId?.toUpperCase() !== issue)
    .filter((row) => !wanted || [row.title ?? '', row.name, row.cwd].some((text) => text.toLowerCase().includes(wanted)))
    .sort((a, b) => (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt));
}

export function LinkConversationPanel({ issueId, onClose }: { issueId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState('');
  const [linking, setLinking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { data, isError: listFailed } = useQuery({ queryKey: ['conversations'], queryFn: fetchConversations, ...usePageStatusPolling('conversations', 10_000) });
  const candidates = linkCandidates(Array.isArray(data) ? data : [], issueId, query).slice(0, 8);
  const now = new Date();

  const link = async (name: string) => {
    setLinking(name);
    setError(null);
    const failure = await linkConversationToIssue(name, issueId).then(() => null, (err: unknown) => err);
    setLinking(null);
    if (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return;
    }
    void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    toast.success(`Linked to ${issueId}`);
    onClose();
  };

  return (
    <section data-testid="link-conversation-panel" aria-label="Link a conversation" className="rounded-md border border-border bg-card p-4">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-[14px] font-medium text-foreground">Link a conversation</h3>
          <p className="mt-1 text-[12px] text-muted-foreground">Pick an earlier conversation that worked on {issueId}. It then shows here and counts toward this ticket.</p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close" className="rounded-md p-1 text-muted-foreground hover:text-foreground"><X aria-hidden className="h-4 w-4" /></button>
      </div>
      <input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Search conversations on this machine"
        aria-label="Search conversations on this machine"
        className="mt-3 h-8 w-full rounded-md border border-input bg-background px-2.5 text-[13px] text-foreground placeholder:text-muted-foreground"
      />
      {error ? <p role="alert" className="mt-2 text-[12px] text-destructive">{error}</p> : null}
      <ul className="mt-2">
        {listFailed && data === undefined ? (
          <li data-testid="link-conversation-error" role="alert" className="py-2 text-[12px] text-destructive-foreground">Could not read this machine's conversations. Try again in a moment.</li>
        ) : candidates.length === 0 ? <li className="py-2 text-[12px] text-muted-foreground">No conversation on this machine matches.</li> : null}
        {candidates.map((row) => (
          <li key={row.name} data-testid={`link-candidate-${row.name}`} className="flex items-center gap-2 border-t border-border py-2 first:border-t-0">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] text-foreground">{row.title ?? row.name}</div>
              <div className="truncate text-[11px] text-muted-foreground">
                {[row.harness ? HARNESS_BRANDS[row.harness].label : null, row.model ? compactModelName(row.model) : null, formatRelativeTime(row.lastActivityAt ?? row.createdAt, now)].filter(Boolean).join(' · ')}
              </div>
            </div>
            <button
              type="button"
              disabled={linking !== null}
              onClick={() => void link(row.name)}
              className="shrink-0 rounded-md border border-border px-2 py-1 text-[12px] text-foreground hover:bg-accent disabled:text-muted-foreground"
            >
              {linking === row.name ? 'Linking…' : 'Link'}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
