/**
 * PAN-6034 (FR-2): send a `/pan` command Home handed to this conversation.
 * Once the session is alive and a fresh hand-off names this conversation,
 * `submit()` runs once; it is the composer's own submit, which sends the
 * draft Home saved. A stale hand-off sends nothing and the command stays in
 * the editor as a draft.
 */
import { useEffect, useRef } from 'react';
import { takePendingComposerCommand } from '../../lib/pendingComposerCommand';

export function usePendingComposerCommand(conversationName: string, sessionAlive: boolean, submit: () => void): void {
  // The latest submit, so the take below runs only when the session or conversation changes.
  const submitRef = useRef(submit);
  useEffect(() => {
    submitRef.current = submit;
  });
  useEffect(() => {
    if (!sessionAlive) return;
    if (takePendingComposerCommand(conversationName) === null) return;
    submitRef.current();
  }, [conversationName, sessionAlive]);
}
