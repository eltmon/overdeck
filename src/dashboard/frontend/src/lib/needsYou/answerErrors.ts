/**
 * PAN-8026 (WI-1) — why an answer did not arrive, by toolUseId. A store, not
 * form state: a send takes the question out of the Needs-you list at once, so
 * its form is unmounted when the error comes, and a new form shows it.
 *
 * UI state only: in memory, never persisted, never pipeline state.
 */
import { create } from 'zustand';

export const useAnswerErrors = create<{
  errors: Record<string, string>;
  set(toolUseId: string, message: string): void;
  clear(toolUseId: string): void;
}>((set) => ({
  errors: {},
  set: (toolUseId, message) => set((state) => ({ errors: { ...state.errors, [toolUseId]: message } })),
  clear: (toolUseId) =>
    set((state) => {
      if (state.errors[toolUseId] === undefined) return state;
      const { [toolUseId]: _, ...errors } = state.errors;
      return { errors };
    }),
}));

/** `PendingQuestionForm`'s `onError`, backed by the store. */
export function reportAnswerError(toolUseId: string, message: string | undefined): void {
  if (message === undefined) useAnswerErrors.getState().clear(toolUseId);
  else useAnswerErrors.getState().set(toolUseId, message);
}
