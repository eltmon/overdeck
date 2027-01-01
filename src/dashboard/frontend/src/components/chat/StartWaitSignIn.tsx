/**
 * The sign-in to Claude, ChatGPT or Google that a waiting conversation needs (PAN-8317), in one line: the
 * same run that Home shows. Before a run the line of the server stands here with its button.
 *
 * A linked conversation signs in on its own machine, and no window of another machine opens here. So it has
 * a button only when the person gets a link and a code. Where the code comes from the page (`paste`), it keeps
 * the line of the server: its machine cannot tell a person from an agent (PAN-8447).
 */
import type { SignInProgram, SignInRun } from '@overdeck/contracts';
import { HOME_VIEW_FAILED } from '../../lib/homeView';
import { useSignIn, type SignInStep } from '../../lib/signIn';
import type { Conversation } from '../CommandDeck/ConversationList';
import { SignInCodeForm, SignInPageLink } from '../home/simple/SignInCodeForm';
import { againLabel, CODE_DID_NOT_WORK, offlineLine } from '../home/simple/signInWords';
import { ActionButton } from './ActionButton';

interface StartWaitSignInProps {
  conversation: Conversation;
  program: SignInProgram;
  label: string;
  line: string;
}

/** The line of a run, and its one button; `null` keeps the line of the server. */
function partOf(run: SignInRun, linked: boolean, again: string): { line: string | null; button: { label: string; does: SignInStep } | null } {
  const startOver = { label: again, does: 'again' } as const;
  switch (run.state) {
    case 'ended': return { line: 'One moment.', button: null };
    case 'failed': return { line: run.codeSent ? CODE_DID_NOT_WORK : 'The sign-in did not work.', button: startOver };
    case 'timed-out': return { line: 'Nothing came back from your browser.', button: startOver };
    case 'asks': return linked ? { line: null, button: startOver } : { line: 'It needs an answer from you.', button: { label: 'Open the window', does: 'window' } };
    case 'open': return { line: 'Finish signing in in your browser.', button: startOver };
  }
}

export function StartWaitSignIn({ conversation, program, label, line }: StartWaitSignInProps) {
  const signIn = useSignIn({ program, conversation: conversation.name });
  const { state, reading, busy, failed, act } = signIn;
  const linked = conversation.origin === 'linked';
  const text = (words: string) => <span className="min-w-0 break-words">{words}</span>;
  if (linked && state?.way !== 'code') return text(line);

  const error = failed ? HOME_VIEW_FAILED : undefined;
  const run = state?.run;
  if (!run) return <>{text(line)}<ActionButton label={label} disabled={reading || busy} error={error} onClick={() => act('start')} /></>;

  const again = againLabel(state.way);
  const part = partOf(run, linked, again);
  const offline = offlineLine(run, again);
  const open = run.state === 'open';
  const page = open ? run.page : null;
  const { button } = part;
  return (
    <>
      {page && state.way === 'paste' ? (
        <>
          {text('Open this page, sign in, and copy the code:')}
          <SignInPageLink address={page.address} />
          <SignInCodeForm key={page.address} small signIn={signIn} />
        </>
      ) : page ? (
        <>
          {text('Open this page and type in this code:')}
          <a className="text-primary underline [overflow-wrap:anywhere]" href={page.address} target="_blank" rel="noreferrer">{page.address}</a>
          <span className="select-all font-mono text-base text-foreground">{page.code}</span>
        </>
      ) : text(open && state.way !== 'browser' ? 'One moment.' : part.line ?? line)}
      {button && <ActionButton label={button.label} disabled={busy} error={error} onClick={() => act(button.does)} />}
      {offline && <span className="basis-full">{offline}</span>}
    </>
  );
}
