/** PAN-8025: the issue whose plan window is open. `PlanDialogHost` in main.tsx shows it, in every window of the app. */
import { create } from 'zustand';
import type { Issue } from '../types';
import { selectIssueByIdentifier, useDashboardStore } from './store';

export const usePlanDialog = create<{
  planDialogIssue: Issue | null;
  setPlanDialogIssue: (issue: Issue | null) => void;
}>((set) => ({
  planDialogIssue: null,
  setPlanDialogIssue: (issue) => set({ planDialogIssue: issue }),
}));

/** The issue's row as it is now, in whatever case the ID was written. */
export const findIssueRow = (issueId: string): Issue | undefined =>
  selectIssueByIdentifier(issueId)(useDashboardStore.getState()) as Issue | undefined;

/** Opens the plan window. An issue that is not in the loaded list still opens, with its ID as the title. */
export function openIssuePlanDialog(issueId: string): void {
  usePlanDialog.getState().setPlanDialogIssue(findIssueRow(issueId) ?? {
    id: issueId, identifier: issueId, title: issueId, status: 'Todo',
    priority: 0, labels: [], url: '', createdAt: '', updatedAt: '',
  });
}
