/**
 * SignInRequest — what agents ask the operator to sign in to, for every viewer, a phone too: nothing is
 * typed into the dashboard, so no root session is needed.
 *
 * A sign-in in the person's own browser (PAN-7838) has a link to the page, and Done and Decline here,
 * because Overdeck cannot see that browser. One in Overdeck's browser (PAN-7797) has the one button that
 * opens the page, and says why it must be there.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { NeedsYouSignIn, NeedsYouSignInGroup } from '@overdeck/contracts';

import { postAnswer } from '../../lib/agentRequestAnswer';
import { openSignIn } from './openSignIn';
import { OwnBrowserLink } from './OwnBrowserLink';

const QUIET = 'inline-flex min-h-8 items-center rounded-md border border-border px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50 max-sm:min-h-touch max-sm:px-4 max-sm:text-sm';

function SiteAndReason({ signIn }: { signIn: NeedsYouSignIn }) {
  return (
    <p className="break-words text-muted-foreground">
      <span className="font-medium text-foreground">{signIn.site}</span>
      {`: ${signIn.reason}`}
    </p>
  );
}

function OwnSignIn({ signIn, url }: { signIn: NeedsYouSignIn; url: string }) {
  const queryClient = useQueryClient();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const answer = async (outcome: 'done' | 'declined') => {
    setSending(true);
    setError(null);
    try {
      setError(await postAnswer(`/api/agent-requests/${encodeURIComponent(signIn.id)}/sign-in`, { outcome }));
    } catch {
      setError('Could not reach the dashboard');
    }
    // Also after a failure: another device may have answered it.
    await queryClient.invalidateQueries({ queryKey: ['agent-requests'] });
    setSending(false);
  };

  return (
    <li className="flex flex-col items-start gap-2">
      <SiteAndReason signIn={signIn} />
      <div className="flex flex-wrap items-center gap-2">
        <OwnBrowserLink url={url} />
        <div className="flex gap-2">
          <button type="button" className={QUIET} disabled={sending} onClick={() => void answer('done')}>Done</button>
          <button type="button" className={QUIET} disabled={sending} onClick={() => void answer('declined')}>Decline</button>
        </div>
      </div>
      {error && <p role="alert" className="text-xs text-destructive-foreground">{error}</p>}
    </li>
  );
}

export function SignInRequest({ group }: { group: NeedsYouSignInGroup }) {
  if (group.browser === 'own') {
    return (
      <div data-testid="sign-in-request" className="flex flex-col items-start gap-2 text-sm">
        <ul className="flex flex-col gap-3">
          {group.signIns.map((signIn) => <OwnSignIn key={signIn.id} signIn={signIn} url={signIn.url ?? ''} />)}
        </ul>
        <p className="text-xs text-muted-foreground">Opens in your own browser. Press Done when you are signed in.</p>
      </div>
    );
  }
  return (
    <div data-testid="sign-in-request" className="flex flex-col items-start gap-2 text-sm">
      <ul className="flex flex-col gap-1">
        {group.signIns.map((signIn) => (
          <li key={signIn.id}>
            <SiteAndReason signIn={signIn} />
            {signIn.why && <p className="break-words text-xs text-muted-foreground">{`Why there: ${signIn.why}`}</p>}
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={() => openSignIn(group.id)}
        className="inline-flex min-h-8 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 max-sm:min-h-touch max-sm:px-4 max-sm:text-sm"
      >
        Open in Overdeck's browser
      </button>
    </div>
  );
}
