/**
 * SignInScreen — the sign-in page an agent waits at, live and in the operator's control (PAN-7797 WI-4).
 *
 * The bar says which site, for whom and why; below it is the phone's tab viewer, on the desktop as well,
 * which takes control by itself (`takeOnOpen`). Several sign-ins of one group get one button per site,
 * oldest first; when one leaves the list, the next one shows. A page the shown tab opens (a sign-in window)
 * takes its place, and the first page comes back when that one is gone.
 *
 * The server notices the end, so the screen only reads the list again: every 3 s, when control is lost and
 * when the tab is gone; for a tab that is gone it asks for a new one first. With no sign-in left it closes itself. Closing it by hand keeps the request.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { NeedsYouSignIn } from '@overdeck/contracts';

import { postAnswer } from '../../lib/agentRequestAnswer';
import { agentRequestDecisions, fetchAgentRequests } from '../../lib/useDecisions';
import { cn } from '../../lib/utils';
import { MobileBrowserTab } from '../mobile/browser/MobileBrowserTab';

export const SIGN_IN_READ_MS = 3_000;
const AGENT_REQUESTS_KEY = ['agent-requests'] as const;
const NO_POPUPS: readonly string[] = [];

export interface SignInScreenProps {
  /** The id of the "Needs you" entry: every pending sign-in of one issue, agent or conversation. */
  readonly groupId: string;
  /** Leaves the screen. The request stays as it is. */
  readonly onClose: () => void;
}

const BUTTON = 'inline-flex min-h-8 items-center justify-center rounded-md border px-3 text-xs font-medium transition-colors disabled:opacity-50 max-sm:min-h-touch max-sm:px-4 max-sm:text-sm';

export default function SignInScreen({ groupId, onClose }: SignInScreenProps) {
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: AGENT_REQUESTS_KEY,
    queryFn: ({ signal }) => fetchAgentRequests(signal),
    refetchInterval: SIGN_IN_READ_MS,
    refetchOnMount: 'always',
    retry: false,
  });
  const decision = agentRequestDecisions(Array.isArray(list.data) ? list.data : []).find((row) => row.id === groupId);
  const group = decision?.agentRequest?.kind === 'sign-in' ? decision.agentRequest : null;
  const signIns = group?.signIns ?? [];

  const [chosenId, setChosenId] = useState<string | null>(null);
  /** The pages that the tab of a request opened, by request id, the shown one last. */
  const [popups, setPopups] = useState<Readonly<Record<string, readonly string[]>>>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const lastShown = useRef<NeedsYouSignIn | null>(null);
  const goneTab = useRef<string | null>(null);
  const declinedRequest = useRef<string | null>(null);
  const ended = useRef(false);

  const active = signIns.find((signIn) => signIn.id === chosenId) ?? signIns[0];
  const activeId = active?.id ?? null;
  const opened = active ? popups[active.id] ?? NO_POPUPS : NO_POPUPS;
  // Only an answer that arrived after the screen opened may close it: the cached list can be older than the entry.
  const nothingLeft = list.isFetchedAfterMount && !list.isError && activeId === null;

  const readAgain = () => void queryClient.invalidateQueries({ queryKey: AGENT_REQUESTS_KEY });

  useEffect(() => {
    if (active) lastShown.current = active;
  }, [active]);

  useEffect(() => {
    const before = document.activeElement;
    screenRef.current?.focus();
    return () => {
      if (before instanceof HTMLElement && document.contains(before)) before.focus();
    };
  }, []);

  useEffect(() => {
    if (!nothingLeft || ended.current) return;
    ended.current = true;
    const last = lastShown.current;
    if (last === null) toast('This sign-in is not waiting any more.');
    else if (goneTab.current === last.tabId) toast('The page was closed.');
    else if (declinedRequest.current === last.id) toast('Declined. The agent gets the answer.');
    else toast.success('Signed in. The agent goes on.');
    onClose();
  }, [nothingLeft, onClose]);

  const answer = async (signIn: NeedsYouSignIn, outcome: 'done' | 'declined') => {
    setSending(true);
    setError(null);
    try {
      const failure = await postAnswer(`/api/agent-requests/${encodeURIComponent(signIn.id)}/sign-in`, { outcome });
      if (failure) setError(failure);
      else if (outcome === 'declined') declinedRequest.current = signIn.id;
    } catch {
      setError('Could not reach the dashboard');
    }
    setSending(false);
    readAgain();
  };

  /** A closed tab has ended its request; one that was lost gets a new tab, which the list then names. */
  const openAgain = async (signIn: NeedsYouSignIn) => {
    try {
      const failure = await postAnswer(`/api/agent-requests/${encodeURIComponent(signIn.id)}/sign-in/open`, {});
      if (failure) setError(failure);
    } catch {
      setError('Could not reach the dashboard');
    }
    readAgain();
  };

  const showPopup = (requestId: string, tabId: string) =>
    setPopups((current) => ({ ...current, [requestId]: [...(current[requestId] ?? NO_POPUPS).filter((id) => id !== tabId), tabId] }));

  const tabGone = (signIn: NeedsYouSignIn, tabId: string) => {
    if (tabId === signIn.tabId) {
      // The viewer reports a tab that is gone on every render.
      if (goneTab.current === tabId) return;
      goneTab.current = tabId;
      void openAgain(signIn);
      return;
    }
    setPopups((current) => ({ ...current, [signIn.id]: (current[signIn.id] ?? NO_POPUPS).filter((id) => id !== tabId) }));
    readAgain();
  };

  const shownTabId = opened.at(-1) ?? active?.tabId;
  // The entry's label names every site; the screen names the one it shows.
  const forWhom = group?.issueId ? ` for ${group.issueId.toUpperCase()}` : '';
  const title = active ? `Sign in to ${active.site}${forWhom}` : 'Sign in';

  return (
    <div ref={screenRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} data-component="sign-in-screen" className="flex h-full flex-col bg-background text-foreground outline-none">
      <header className="flex shrink-0 flex-col gap-2 border-b border-border bg-card px-4 pb-3 pt-[calc(env(safe-area-inset-top)+0.75rem)]">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h1 className="break-words text-base font-medium">{title}</h1>
            {active && <p className="break-words text-sm text-muted-foreground">{active.reason}</p>}
            {active?.why && <p className="break-words text-xs text-muted-foreground">{`Why there: ${active.why}`}</p>}
          </div>
          <button type="button" aria-label="Close and sign in later" onClick={onClose} className="-mr-2 -mt-1 flex min-h-touch min-w-touch shrink-0 items-center justify-center text-muted-foreground hover:text-foreground">
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>
        {signIns.length > 1 && (
          <div role="group" aria-label="Sites" className="flex flex-wrap gap-2">
            {signIns.map((signIn) => (
              <button
                key={signIn.id}
                type="button"
                aria-pressed={signIn.id === activeId}
                onClick={() => setChosenId(signIn.id)}
                className={cn(BUTTON, 'border-border text-foreground', signIn.id === activeId ? 'selected-fill' : 'hover:bg-accent')}
              >
                {signIn.site}
              </button>
            ))}
          </div>
        )}
        {active && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <p className="min-w-0 flex-1 basis-64 text-xs text-muted-foreground">This is Overdeck's browser. A sign-in in your own Chrome does not reach the agent.</p>
            {opened.length > 0 && (
              <button type="button" onClick={() => setPopups((current) => ({ ...current, [active.id]: NO_POPUPS }))} className={cn(BUTTON, 'border-border text-foreground hover:bg-accent')}>
                Back to the first page
              </button>
            )}
            <div className="ml-auto flex shrink-0 gap-3">
              <button type="button" disabled={sending} onClick={() => void answer(active, 'declined')} className={cn(BUTTON, 'border-border text-foreground hover:bg-accent')}>
                Decline
              </button>
              <button type="button" disabled={sending} onClick={() => void answer(active, 'done')} className={cn(BUTTON, 'border-transparent bg-primary text-primary-foreground hover:opacity-90')}>
                Done
              </button>
            </div>
          </div>
        )}
        {error && <p role="alert" className="text-xs text-destructive-foreground">{error}</p>}
      </header>
      <div className="min-h-0 flex-1">
        {active && shownTabId ? (
          <MobileBrowserTab
            key={shownTabId}
            tabId={shownTabId}
            onBack={onClose}
            header={false}
            takeOnOpen
            allowFloat={false}
            onPopup={(tabId) => showPopup(active.id, tabId)}
            onClosed={() => tabGone(active, shownTabId)}
            onControlLost={readAgain}
          />
        ) : (
          <p role="status" className="px-4 py-3 text-sm text-muted-foreground">{list.isError ? 'Could not read the sign-in. Trying again…' : 'Loading the sign-in…'}</p>
        )}
      </div>
    </div>
  );
}
