/** PAN-8319 (D-16): a turn that did not work, and the one button that sends the same message again. */
import { useState } from 'react';
import { useComposerStore } from '../../../lib/composerStore';
import type { ChatMessage, FailedMessage } from '../../chat/chat-types';
import type { Conversation } from '../../CommandDeck/conversation-types';
import { SIMPLE_BUTTON } from './simpleButtons';
import { useSimpleSend, useWakeSession } from './useSimpleSend';

interface SimpleFailureProps {
  conversation: Conversation;
  /** The rows that the server has. */
  saved: readonly ChatMessage[];
  /** The message to send again; null when no person wrote one. */
  text: string | null;
  /** This message did not reach the AI. */
  unsent: FailedMessage | undefined;
}

export function SimpleFailure({ conversation, saved, text, unsent }: SimpleFailureProps) {
  const { name } = conversation;
  const wake = useWakeSession(conversation);
  const send = useSimpleSend(conversation, saved);
  const [trying, setTrying] = useState(false);

  const again = async () => {
    if (!unsent) return text === null ? wake() : send(text);
    const store = useComposerStore.getState();
    if (unsent.retryable === false) {
      store.removeFailed(name, unsent.id);
      return send(unsent.text);
    }
    // Under its own id, so a message that did arrive is not there twice.
    await wake();
    await store.retryFailed(name, unsent.id, unsent.text, saved.length, undefined, saved.map(({ id }) => id));
  };
  const press = () => {
    setTrying(true);
    // What fails again shows this same line again.
    void again().catch(() => undefined).then(() => setTrying(false));
  };

  return (
    <div role="alert" data-component="simple-failure" className="flex flex-col items-start gap-3">
      <p>This did not work, and it is not your fault. Your message is saved.</p>
      <button type="button" className={SIMPLE_BUTTON} disabled={trying} onClick={press}>Try again</button>
    </div>
  );
}
