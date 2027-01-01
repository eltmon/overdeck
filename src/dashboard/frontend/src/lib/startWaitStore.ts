/** PAN-8032, PAN-8078: the one question before the start of an issue that is held back, waits, or could not be checked. `StartWaitDialogHost` in main.tsx asks it. */
import { create } from 'zustand';
import type { PickupConstraint } from '../components/backlog/pickupStatus';

export type StartWaitAnswer = 'start' | 'later' | 'again' | 'cancel';

export interface StartWaitQuestion {
  issueId: string;
  /** Why nothing starts it by itself, one sentence each: parked, ruled out, objected to. */
  reasons: readonly string[];
  constraint: PickupConstraint | null;
  /** Overdeck could not check what it waits for. */
  unread: boolean;
}

export const useStartWait = create<{
  question: StartWaitQuestion | null;
  answer: (answer: StartWaitAnswer) => void;
}>(() => ({ question: null, answer: () => {} }));

/** A second question answers the first one with "cancel". */
export function askStartWait(question: StartWaitQuestion): Promise<StartWaitAnswer> {
  useStartWait.getState().answer('cancel');
  return new Promise((resolve) => {
    useStartWait.setState({
      question,
      answer: (answer) => {
        useStartWait.setState({ question: null, answer: () => {} });
        resolve(answer);
      },
    });
  });
}
