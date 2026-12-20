/**
 * Open state of the Start an issue dialog (PAN-6887). Project Home, its message
 * box (PAN-6899), the left column and the command palette open it; one host mounted in main.tsx renders
 * it, so it also works in a detached Home window.
 */
import { create } from 'zustand'

export interface StartIssueDialogOptions {
  /** The project to search: a projects.yaml key or a display name. */
  projectKey?: string
  /** Show a Project select, for a caller with no project of its own. */
  chooseProject?: boolean
  /** The first search text: an issue ID, or text to search. */
  query?: string
  /** Open the create step, with `query` as the title. */
  create?: boolean
  /** Called once, when the dialog has opened, planned, started or created an issue; never on cancel. */
  onFinished?: () => void
}

interface StartIssueDialogState extends StartIssueDialogOptions {
  open: boolean
  close: () => void
}

export const useStartIssueDialogStore = create<StartIssueDialogState>((set) => ({
  open: false,
  close: () => set({ open: false, projectKey: undefined, chooseProject: undefined, query: undefined, create: undefined, onFinished: undefined }),
}))

export function openStartIssueDialog({ projectKey, chooseProject, query, create, onFinished }: StartIssueDialogOptions = {}): void {
  useStartIssueDialogStore.setState({ open: true, projectKey, chooseProject, query, create, onFinished })
}
