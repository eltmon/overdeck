import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Copy, ExternalLink, GitPullRequest, Unlink } from 'lucide-react';
import { parsePullRequestRef, parseTrackerIssueUrl, type PullRequestLink } from '@overdeck/contracts';
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRoot,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '../shared/ContextMenu';
import { TranscriptIssueLink } from './TranscriptIssueLink';
import { isNativeShell } from '../../lib/nativeShell';
import { useStageDeckActions } from '../Stage/StageDeckContext';
import { routeBrowserLink } from '../../lib/browserLinkRouting';
import { isLoopbackUrl, LINK_LONG_PRESS_MS, MobileBrowserLinkContext } from '../mobile/browser/mobileLinkContext';

/**
 * PAN-3822 WI-7 / PAN-4714: inside a conversation transcript, PR/MR URLs get a
 * right-click link/unlink menu and tracker issue URLs of registered projects
 * open that issue's drawer on a plain click. ConversationPanel provides the
 * open conversation; ChatMarkdown renders every link through `TranscriptLink`,
 * which adds this behaviour only inside a conversation. Everywhere else a link
 * is a plain new-tab link.
 *
 * PAN-6663: the PR menu replaces the browser's own menu, so it carries the two
 * items people use there most: open in a new tab and copy the link address.
 */

interface ConversationPullRequestContextValue {
  conversationName: string;
  effective: PullRequestLink | null;
}

const ConversationPullRequestContext = createContext<ConversationPullRequestContextValue | null>(null);
/** PAN-6445: the name alone, so a pull-request link change does not re-render every ChatMarkdown. */
const ConversationNameContext = createContext<string | null>(null);

export function ConversationPullRequestProvider({ conversation, children }: {
  conversation: { name: string; pullRequest?: PullRequestLink | null };
  children: ReactNode;
}) {
  return (
    <ConversationNameContext.Provider value={conversation.name}>
      <ConversationPullRequestContext.Provider value={{ conversationName: conversation.name, effective: conversation.pullRequest ?? null }}>
        {children}
      </ConversationPullRequestContext.Provider>
    </ConversationNameContext.Provider>
  );
}

/** PAN-5339 D4: the viewed conversation's name, or null outside a transcript. */
export function useTranscriptConversation(): { conversationName: string } | null {
  const conversationName = useContext(ConversationNameContext);
  return conversationName === null ? null : { conversationName };
}

export function TranscriptLink({ href, className, children, ownerConversation }: { href: string | undefined; className?: string; children: ReactNode; ownerConversation?: string }) {
  const context = useContext(ConversationPullRequestContext);
  // PAN-6051 D-10: on the phone, MobileApp provides this; on the desktop it is null.
  const phone = useContext(MobileBrowserLinkContext);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressed = useRef(false);
  useEffect(() => () => {
    if (pressTimer.current !== null) clearTimeout(pressTimer.current);
  }, []);
  const deck = useStageDeckActions();
  const browserDeck = deck?.openBrowserBeside
    ? { deckKey: deck.deckKey, openBrowserBeside: deck.openBrowserBeside, revealPane: deck.revealPane }
    : null;
  const ref = context && href ? parsePullRequestRef(href) : null;
  const issueRef = context && href && !ref ? parseTrackerIssueUrl(href) : null;
  if (href && issueRef) {
    return <TranscriptIssueLink href={href} issueRef={issueRef} className={className}>{children}</TranscriptIssueLink>;
  }
  const conversationName = context?.conversationName ?? ownerConversation;
  if (phone && href && /^https?:\/\//i.test(href)) {
    const endPress = () => {
      if (pressTimer.current !== null) clearTimeout(pressTimer.current);
      pressTimer.current = null;
    };
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className={className}
        style={{ WebkitTouchCallout: 'none' }}
        onPointerDown={() => {
          longPressed.current = false;
          endPress();
          pressTimer.current = setTimeout(() => {
            pressTimer.current = null;
            longPressed.current = true;
            phone.showActions(href, conversationName ?? null);
          }, LINK_LONG_PRESS_MS);
        }}
        onPointerUp={endPress}
        onPointerLeave={endPress}
        onPointerCancel={endPress}
        onContextMenu={(event) => event.preventDefault()}
        onClick={(event) => {
          // The click that ends a long press only opened the sheet.
          if (longPressed.current) {
            longPressed.current = false;
            event.preventDefault();
            return;
          }
          // The phone's own browser cannot reach the machine's localhost.
          if (isLoopbackUrl(href)) {
            event.preventDefault();
            phone.openInBrowser(href, conversationName ?? null);
            return;
          }
          // Any other link opens as it always has: with no Stage deck, in the system browser.
          if (!conversationName) return;
          event.preventDefault();
          void routeBrowserLink({ url: href, owner: { kind: 'conversation', name: conversationName }, modifiers: { shift: false, mod: false }, deck: null });
        }}
      >
        {children}
      </a>
    );
  }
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
  if (!context || !ref || !href || isNativeShell()) return anchor;
  return <PullRequestLinkMenu context={context} prRef={ref} href={href} anchor={anchor} />;
}

/** Runs a link/unlink request; resolves to the error text, or null on success. */
async function requestPullRequestLinkMutation(request: Promise<Response>): Promise<string | null> {
  try {
    const res = await request;
    const data = await res.json().catch(() => null) as { error?: string } | null;
    if (res.ok) return null;
    return data?.error || 'Request failed';
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function PullRequestLinkMenu({ context, prRef, href, anchor }: {
  context: ConversationPullRequestContextValue;
  prRef: NonNullable<ReturnType<typeof parsePullRequestRef>>;
  href: string;
  anchor: ReactNode;
}) {
  const queryClient = useQueryClient();
  const { conversationName, effective } = context;
  const isShown = effective !== null && effective.host === prRef.host
    && effective.repository === prRef.repository && effective.number === prRef.number;
  const base = `/api/conversations/${encodeURIComponent(conversationName)}/pull-requests`;

  const run = async (request: Promise<Response>, success: string) => {
    const error = await requestPullRequestLinkMutation(request);
    if (error !== null) {
      toast.error(error, { duration: 6000 });
      return;
    }
    void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    void queryClient.invalidateQueries({ queryKey: ['conversation-pull-requests', conversationName] });
    toast.success(success, { duration: 4000 });
  };

  return (
    <ContextMenuRoot>
      <ContextMenuTrigger asChild>{anchor}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuLabel>{prRef.repository}#{prRef.number}</ContextMenuLabel>
        <ContextMenuItem onSelect={() => { window.open(href, '_blank', 'noopener,noreferrer'); }}>
          <ExternalLink size={14} />
          Open in new tab
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => {
            navigator.clipboard.writeText(href).then(
              () => { toast.success('Link copied', { duration: 3000 }); },
              () => { toast.error('Could not copy the link', { duration: 6000 }); },
            );
          }}
        >
          <Copy size={14} />
          Copy link address
        </ContextMenuItem>
        <ContextMenuSeparator />
        {isShown ? (
          <ContextMenuItem onSelect={() => { void run(fetch(`${base}?ref=${encodeURIComponent(prRef.url)}`, { method: 'DELETE' }), `Unlinked #${prRef.number}`); }}>
            <Unlink size={14} />
            Detach PR from this conversation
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
            Attach PR to this conversation
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenuRoot>
  );
}
