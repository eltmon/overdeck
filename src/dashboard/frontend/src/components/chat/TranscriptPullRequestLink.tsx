import { createContext, useContext, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { GitPullRequest, Unlink } from 'lucide-react';
import { parsePullRequestRef, parseTrackerIssueUrl, type PullRequestLink } from '@overdeck/contracts';
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRoot,
  ContextMenuTrigger,
} from '../shared/ContextMenu';
import { TranscriptIssueLink } from './TranscriptIssueLink';
import { isNativeShell } from '../../lib/nativeShell';
import { useStageDeck } from '../Stage/StageDeckContext';
import { routeBrowserLink } from '../../lib/browserLinkRouting';

/**
 * PAN-3822 WI-7 / PAN-4714: inside a conversation transcript, PR/MR URLs get a
 * right-click link/unlink menu and tracker issue URLs of registered projects
 * open that issue's drawer on a plain click. ConversationPanel provides the
 * open conversation; ChatMarkdown renders every link through `TranscriptLink`,
 * which adds this behaviour only inside a conversation. Everywhere else a link
 * is a plain new-tab link.
 */

interface ConversationPullRequestContextValue {
  conversationName: string;
  effective: PullRequestLink | null;
}

const ConversationPullRequestContext = createContext<ConversationPullRequestContextValue | null>(null);

export function ConversationPullRequestProvider({ conversation, children }: {
  conversation: { name: string; pullRequest?: PullRequestLink | null };
  children: ReactNode;
}) {
  return (
    <ConversationPullRequestContext.Provider value={{ conversationName: conversation.name, effective: conversation.pullRequest ?? null }}>
      {children}
    </ConversationPullRequestContext.Provider>
  );
}

/** PAN-5339 D4: the viewed conversation's name, or null outside a transcript. */
export function useTranscriptConversation(): { conversationName: string } | null {
  const context = useContext(ConversationPullRequestContext);
  return context ? { conversationName: context.conversationName } : null;
}

export function TranscriptLink({ href, className, children, ownerConversation }: { href: string | undefined; className?: string; children: ReactNode; ownerConversation?: string }) {
  const context = useContext(ConversationPullRequestContext);
  const deck = useStageDeck();
  const browserDeck = deck?.openBrowserBeside
    ? { deckKey: deck.deckKey, openBrowserBeside: deck.openBrowserBeside, revealPane: deck.revealPane }
    : null;
  const ref = context && href ? parsePullRequestRef(href) : null;
  const issueRef = context && href && !ref ? parseTrackerIssueUrl(href) : null;
  if (href && issueRef) {
    return <TranscriptIssueLink href={href} issueRef={issueRef} className={className}>{children}</TranscriptIssueLink>;
  }
  const conversationName = context?.conversationName ?? ownerConversation;
  const routeLink = href && conversationName && /^https?:\/\//i.test(href)
    ? (event: React.MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        void routeBrowserLink({
          url: href,
          owner: { kind: 'conversation', name: conversationName },
          modifiers: { shift: event.shiftKey, mod: event.ctrlKey || event.metaKey },
          deck: browserDeck,
        });
      }
    : undefined;
  const anchor = (
    <a href={href} target="_blank" rel="noopener noreferrer" className={className} onClick={routeLink}>
      {children}
    </a>
  );
  // The phone app (PAN-4837) cannot link or unlink: the link only opens.
  if (!context || !ref || isNativeShell()) return anchor;
  return <PullRequestLinkMenu context={context} prRef={ref} anchor={anchor} />;
}

function PullRequestLinkMenu({ context, prRef, anchor }: {
  context: ConversationPullRequestContextValue;
  prRef: NonNullable<ReturnType<typeof parsePullRequestRef>>;
  anchor: ReactNode;
}) {
  const queryClient = useQueryClient();
  const { conversationName, effective } = context;
  const isShown = effective !== null && effective.host === prRef.host
    && effective.repository === prRef.repository && effective.number === prRef.number;
  const base = `/api/conversations/${encodeURIComponent(conversationName)}/pull-requests`;

  const run = async (request: Promise<Response>, success: string) => {
    try {
      const res = await request;
      const data = await res.json().catch(() => null) as { error?: string } | null;
      if (!res.ok) throw new Error(data?.error || 'Request failed');
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['conversation-pull-requests', conversationName] });
      toast.success(success, { duration: 4000 });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err), { duration: 6000 });
    }
  };

  return (
    <ContextMenuRoot>
      <ContextMenuTrigger asChild>{anchor}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuLabel>{prRef.repository}#{prRef.number}</ContextMenuLabel>
        {isShown ? (
          <ContextMenuItem onSelect={() => { void run(fetch(`${base}?ref=${encodeURIComponent(prRef.url)}`, { method: 'DELETE' }), `Unlinked #${prRef.number}`); }}>
            <Unlink size={14} />
            Unlink from conversation
          </ContextMenuItem>
        ) : (
          <ContextMenuItem
            onSelect={() => {
              void run(fetch(base, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ref: prRef.url }),
              }), `Linked ${prRef.repository}#${prRef.number}`);
            }}
          >
            <GitPullRequest size={14} />
            Link to conversation
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenuRoot>
  );
}
