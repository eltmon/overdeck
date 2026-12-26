/** PAN-7201: which question the dialog shows. Holds an id only, so it imports nothing that reads questions. */
import { create } from 'zustand';

interface AgentQuestionDialogState {
  questionId: string | null;
  open: (questionId: string) => void;
  close: () => void;
}

export const useAgentQuestionDialogStore = create<AgentQuestionDialogState>((set) => ({
  questionId: null,
  open: (questionId) => set({ questionId }),
  close: () => set({ questionId: null }),
}));

export function openAgentQuestionDialog(questionId: string): void {
  useAgentQuestionDialogStore.getState().open(questionId);
}
