/**
 * SignInRequest — what agents ask the operator to sign in to, with the one button that opens the page
 * (PAN-7797 WI-4). Every viewer gets the button, a phone too: the sign-in happens on the page itself, so
 * nothing is typed into the dashboard and no root session is needed.
 */
import type { NeedsYouSignInGroup } from '@overdeck/contracts';

import { openSignIn, openSignInLabel } from './openSignIn';

export function SignInRequest({ group }: { group: NeedsYouSignInGroup }) {
  return (
    <div data-testid="sign-in-request" className="flex flex-col items-start gap-2 text-sm">
      <ul className="flex flex-col gap-1">
        {group.signIns.map((signIn) => (
          <li key={signIn.id} className="break-words text-muted-foreground">
            <span className="font-medium text-foreground">{signIn.site}</span>
            {`: ${signIn.reason}`}
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={() => openSignIn(group.id)}
        className="inline-flex min-h-8 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 max-sm:min-h-11 max-sm:px-4 max-sm:text-sm"
      >
        {openSignInLabel(group)}
      </button>
    </div>
  );
}
