/**
 * PAN-6511 (D-5) — question and plan answer drafts, kept across a refused
 * send. A failed post un-marks the subject (`unmarkAnswered`), which remounts
 * its answer form in the Needs-you list; without this store the remount
 * would lose whatever the operator had typed.
 *
 * Keyed by toolUseId, so a draft outlives the form that wrote it.
 * UI state only: in memory, never persisted, never pipeline state.
 */
import { create } from 'zustand';

export interface QuestionDraft {
  /** The chosen labels per question; more than one only where the question allows it. */
  chosen: string[][];
  customText: string;
}

export const useAnswerDrafts = create<{
  questions: Record<string, QuestionDraft>;
  plans: Record<string, string>;
  setQuestion(toolUseId: string, draft: QuestionDraft): void;
  setPlan(toolUseId: string, feedback: string): void;
  /** Drops both the question and plan draft for a toolUseId once it is answered. */
  clear(toolUseId: string): void;
}>((set) => ({
  questions: {},
  plans: {},
  setQuestion: (toolUseId, draft) => set((state) => ({ questions: { ...state.questions, [toolUseId]: draft } })),
  setPlan: (toolUseId, feedback) => set((state) => ({ plans: { ...state.plans, [toolUseId]: feedback } })),
  clear: (toolUseId) =>
    set((state) => {
      const questions = { ...state.questions };
      const plans = { ...state.plans };
      delete questions[toolUseId];
      delete plans[toolUseId];
      return { questions, plans };
    }),
}));
