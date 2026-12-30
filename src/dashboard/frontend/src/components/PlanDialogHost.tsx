/** PAN-8025: the app's one plan window, mounted in main.tsx. `usePlanDialog` says for which issue it is open. */
import { lazy, Suspense } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { usePlanDialog } from '../lib/planDialogStore';
import { refreshDashboardState } from '../lib/refresh-dashboard-state';

// Lazy: main.tsx mounts this host, and the window with its terminal must stay out of the first bundle.
const PlanDialog = lazy(() => import('./PlanDialog').then((m) => ({ default: m.PlanDialog })));

export function PlanDialogHost() {
  const queryClient = useQueryClient();
  const issue = usePlanDialog((s) => s.planDialogIssue);
  if (!issue) return null;
  const close = () => usePlanDialog.getState().setPlanDialogIssue(null);
  return (
    <Suspense fallback={null}>
      <PlanDialog
        key={issue.identifier}
        issue={issue}
        isOpen
        onClose={close}
        onComplete={() => {
          close();
          void refreshDashboardState(queryClient);
        }}
      />
    </Suspense>
  );
}
