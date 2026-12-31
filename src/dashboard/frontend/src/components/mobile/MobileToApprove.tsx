/**
 * The phone tab "To approve" (PAN-7881 WI-4), for `/m` in a browser and for the phone app, which
 * renders the same screens over its encrypted channel.
 *
 * `/m?tab=to-approve&entry=<id>` marks that entry and scrolls to it, also when it has ended meanwhile.
 */
import { useEffect, useRef } from 'react';

import { showsToApprove, useToApprove } from '../../lib/toApprove';
import { ToApproveList } from '../toApprove/ToApproveList';
import { phoneListPhase, PhoneListState } from './PhonePrimitives';

/**
 * Puts `element` at the top of the shell's scroller. `scrollIntoView` would also pan the page, which the
 * shell pins to the visible part of the screen.
 */
function scrollInShell(element: Element | null | undefined): void {
  const scroller = element?.closest('main');
  if (!element || !scroller) return;
  scroller.scrollTop += element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12;
}

/** The keyboard makes the shell shorter after a field got the focus, so the field is moved into view then. */
function useFieldAboveKeyboard(root: React.RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const show = () => {
      const field = document.activeElement;
      if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) || !root.current?.contains(field)) return;
      // After the shell has taken its new height, which happens in the same event.
      requestAnimationFrame(() => {
        const scroller = field.closest('main');
        if (!scroller) return;
        const [box, frame] = [field.getBoundingClientRect(), scroller.getBoundingClientRect()];
        if (box.bottom > frame.bottom || box.top < frame.top) scrollInShell(field);
      });
    };
    viewport.addEventListener('resize', show);
    return () => viewport.removeEventListener('resize', show);
  }, [root]);
}

export function MobileToApprove({ entryId }: { entryId: string | null }) {
  const { feed, query } = useToApprove();
  const root = useRef<HTMLElement>(null);
  const known = entryId !== null && [...feed.entries, ...feed.decided].some(({ id }) => id === entryId);
  useFieldAboveKeyboard(root);
  useEffect(() => {
    if (known) scrollInShell(root.current?.querySelector(`[data-entry-id="${CSS.escape(entryId!)}"]`));
  }, [known, entryId]);

  // An owner with other writers sees the list's own words when nothing waits.
  const phase = phoneListPhase(query, query.data && (showsToApprove(feed) || feed.decided.length > 0) ? 1 : 0);
  if (phase !== 'ready') {
    return (
      <PhoneListState
        phase={phase}
        loading="Loading the messages…"
        empty={{ title: 'No message waits for you.', detail: 'Messages of other people show up here before any model reads them.' }}
        error={{ title: 'Couldn’t load the messages.' }}
        retry="Load the messages again"
        retrying={query.isFetching}
        onRetry={() => void query.refetch()}
      />
    );
  }
  return (
    <section ref={root} aria-label="To approve" className="space-y-2 px-3 py-3">
      <p className="px-1 text-xs text-muted-foreground">Messages of other people, and what Overdeck wants to send. No model reads a message before you approve it or its countdown ends.</p>
      {entryId !== null && !known && <p role="status" className="px-1 text-sm text-foreground">This message is not in the list any more.</p>}
      <ToApproveList feed={feed} entryId={entryId} />
    </section>
  );
}
