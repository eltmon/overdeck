/**
 * PAN-7651: the note line of a conversation row whose connection to Claude
 * broke. Overdeck never writes to a conversation of the operator, so its line
 * holds Continue. The phone shows the text only; a tap on the row opens the
 * conversation.
 */
import { useState } from 'react';
import { connectionBreakText, offersContinue } from '@overdeck/contracts';

import { sendConversationMessage, sendFailureDetails } from '../../lib/composerSend';
import { localSession, useConnectionBreak } from '../../lib/useConnectionBreak';
import type { Conversation } from './conversation-types';
import css from './styles/conversation-thread.module.css';

/** What Continue sends, as the operator. */
export const CONTINUE_MESSAGE = 'The connection to Claude broke in the middle of your answer. Go on where you stopped.';

function ContinueButton({ name }: { name: string }) {
  // After a message went out, or may have, the button stays off until the line goes away.
  const [state, setState] = useState<'ready' | 'sending' | 'failed' | 'unknown'>('ready');
  const press = () => {
    setState('sending');
    sendConversationMessage(name, CONTINUE_MESSAGE, undefined, undefined, undefined, { clientMessageId: crypto.randomUUID() })
      .catch((error: unknown) => setState(sendFailureDetails(error).deliveryUnknown ? 'unknown' : 'failed'));
  };
  return (
    <>
      <button type="button" className={css.noteAction} disabled={state === 'sending' || state === 'unknown'}
        onClick={(event) => { event.stopPropagation(); press(); }} onKeyDown={(event) => event.stopPropagation()}>
        Continue
      </button>
      {state === 'failed' && <span role="alert">Not sent. Open the conversation to look.</span>}
      {state === 'unknown' && <span role="alert">Not known whether it arrived. Open the conversation to look.</span>}
    </>
  );
}

export function ConnectionBreakNote({ conv, phone }: { conv: Conversation; phone: boolean }) {
  const entry = useConnectionBreak(localSession(conv));
  if (!entry) return null;
  // Red only where somebody has to do something; the others go on by themselves.
  const waitsForPerson = offersContinue(entry);
  return (
    <span className={`${css.note} ${css.noteWrap} ${waitsForPerson ? css.noteStuck : ''}`} data-note="connection">
      <span>{connectionBreakText(entry)}</span>
      {!phone && waitsForPerson && <ContinueButton key={entry.since} name={conv.name} />}
    </span>
  );
}
