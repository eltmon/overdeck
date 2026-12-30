/** PAN-8032: the question before the start of an issue that waits for another one. `StartWaitDialogHost` in main.tsx asks it. */
import { create } from 'zustand';
import type { PickupConstraint } from '../components/backlog/pickupStatus';

export type StartWaitAnswer = 'start' | 'later' | 'cancel';

export interface StartWaitQuestion {
  issueId: string;
  constraint: PickupConstraint;
  /** False when a release does not start it later: it is parked, ruled out, objected to, or an epic. */
  canWait: boolean;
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
