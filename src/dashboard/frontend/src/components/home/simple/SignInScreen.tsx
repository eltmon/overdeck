/**
 * SignInScreen (PAN-8317): the sign-in to Claude, ChatGPT or Google, from the first click to the moment
 * Overdeck goes on. The provider's own page asks for the password; Overdeck only says how far it is.
 * Mockup: screen `signin` of `docs/design/pan-8158`. Its other states are in `.pan/drafts/PAN-8317.md`, WI-4, and
 * those of the way `paste`, where the person brings a code from the page, in `.pan/drafts/PAN-8447.md`, WI-2.
 */
import type { ReactNode } from 'react';
import type { SignInProgram, SignInRun } from '@overdeck/contracts';
import { HOME_VIEW_FAILED } from '../../../lib/homeView';
import type { SignIn, SignInStep } from '../../../lib/signIn';
import { accountNameOf } from './simpleAccount';
import { SIMPLE_BUTTON, SIMPLE_PRIMARY_BUTTON } from './simpleButtons';
import { SignInCodeForm, SignInPageLink } from './SignInCodeForm';
import { againLabel, offlineLine } from './signInWords';
import { SimpleHeading } from './SimpleHeading';

export interface SignInScreenProps {
  program: SignInProgram;
  signIn: SignIn;
  /** A message waits for the sign-in. Without one the person says later what to make. */
  saved: boolean;
  /** The way to another account, while there is one. */
  another?: { busy: boolean; failed: boolean; onClick: () => void } | undefined;
}

interface Screen {
  title: string;
  lines: readonly string[];
  button: { label: string; does: SignInStep; primary: boolean };
}

const ONE_MOMENT = 'One moment. Overdeck is getting ready.';

/** The words of each state. `again` is the one button that starts over: a page, or a new code. */
function screenOf(run: SignInRun | null, name: string, saved: boolean, again: string): Screen {
  const idea = saved ? ['Your idea is saved.'] : [];
  const later = saved ? [] : ['After that, you say what you want to make.'];
  const line = (...sentences: string[]) => sentences.join(' ');
  switch (run?.state) {
    case undefined:
      return {
        title: `Now sign in to ${name}`,
        lines: saved ? ['Your message goes out by itself when you are signed in.'] : later,
        button: { label: `Sign in to ${name}`, does: 'start', primary: true },
      };
    case 'asks':
      return {
        title: `${name} needs an answer from you`,
        lines: [line('Answer in the window that opens.', ...idea, ...later)],
        button: { label: 'Open the window', does: 'window', primary: true },
      };
    case 'failed':
      if (run.codeSent) {
        return {
          title: 'This code did not work',
          lines: [line(...idea, `${again}, and type it in here.`, ...later)],
          button: { label: again, does: 'again', primary: true },
        };
      }
      return {
        title: 'This did not work, and it is not your fault',
        lines: [line(...idea, `${again}, and use the account that you want for Overdeck.`, ...later)],
        button: { label: again, does: 'again', primary: true },
      };
    case 'timed-out':
      return {
        title: 'Nothing came back from your browser',
        lines: [line(...idea, 'Overdeck stopped waiting after ten minutes.')],
        button: { label: again, does: 'again', primary: true },
      };
    default:
      return {
        title: 'Finish signing in in your browser',
        lines: [line(`You sign in on ${name}'s own page. Overdeck never sees your password.`, ...idea, ...later)],
        button: { label: again, does: 'again', primary: false },
      };
  }
}

function CodePage({ page }: { page: SignInRun['page'] }) {
  if (!page) return <p role="status">{ONE_MOMENT}</p>;
  return (
    <div>
      <p>Open this page and type in this code:</p>
      <p><a className="text-primary underline [overflow-wrap:anywhere]" href={page.address} target="_blank" rel="noreferrer">{page.address}</a></p>
      <p className="mt-2 select-all font-mono text-[32px] leading-tight tracking-wider">{page.code}</p>
    </div>
  );
}

/** The way `paste`: the person brings the code back. Without a page the code is not wanted yet, or it is on its way. */
function PastePage({ page, signIn }: { page: SignInRun['page']; signIn: SignIn }) {
  if (!page) return <p role="status">{ONE_MOMENT}</p>;
  return (
    <>
      <div>
        <p>Open this page, sign in, and copy the code that it shows:</p>
        <p><SignInPageLink address={page.address} /></p>
      </div>
      <SignInCodeForm key={page.address} signIn={signIn} />
    </>
  );
}

export function SignInScreen({ program, signIn, saved, another }: SignInScreenProps) {
  const { state, reading, busy, failure, openedAgain, act } = signIn;
  const run = state?.run ?? null;
  if (reading || run?.state === 'ended' || (busy && !run)) return <p role="status" className="text-muted-foreground">{ONE_MOMENT}</p>;

  const way = state?.way;
  const again = againLabel(way);
  const { title, lines, button } = screenOf(run, accountNameOf(program), saved, again);
  const offline = run && offlineLine(run, again);

  const hint = (): ReactNode => {
    if (run?.state !== 'open' || way !== 'browser') return null;
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {openedAgain ? 'The page is open again.' : 'Did you close the page, or use the wrong account? Open the page again.'}
      </p>
    );
  };

  return (
    <>
      <SimpleHeading key={title}>{title}</SimpleHeading>
      {lines.map((text) => <p key={text}>{text}</p>)}
      {run?.state === 'open' && way === 'code' && <CodePage page={run.page} />}
      {run?.state === 'open' && way === 'paste' && <PastePage page={run.page} signIn={signIn} />}
      {offline && <p role="status">{offline}</p>}
      <div className="flex flex-wrap items-center gap-2.5">
        <button type="button" className={button.primary ? SIMPLE_PRIMARY_BUTTON : SIMPLE_BUTTON} disabled={busy} onClick={() => act(button.does)}>{button.label}</button>
        {another && <button type="button" className={SIMPLE_BUTTON} disabled={another.busy} onClick={another.onClick}>Use another account</button>}
      </div>
      {hint()}
      {(failure || another?.failed) && <p role="alert">{failure ?? HOME_VIEW_FAILED}</p>}
    </>
  );
}
