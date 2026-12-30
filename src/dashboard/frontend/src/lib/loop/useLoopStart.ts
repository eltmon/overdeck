/**
 * PAN-6143 (WI-2, D-5), PAN-8025 — the Loop page's one Start: `requestIssueStart`, as in every other place. The row
 * that was pressed last says "Starting…" until its start is through, and no other row starts in that time.
 */
import { useState } from 'react';
import { useIsMutating, useQueryClient } from '@tanstack/react-query';
import { useConfirm } from '../../components/DialogProvider';
import { requestIssueStart, startIssueKey } from '../issueStart';

export function useLoopStart(): { start(issueId: string): void; pendingIssueId: string | null } {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [pressed, setPressed] = useState<string | null>(null);
  const sending = useIsMutating({ mutationKey: startIssueKey(pressed ?? ''), exact: true }) > 0;
  const pendingIssueId = sending ? pressed : null;

  const start = (issueId: string) => {
    if (pendingIssueId) return;
    setPressed(issueId);
    void requestIssueStart({ queryClient, confirm }, issueId);
  };

  return { start, pendingIssueId };
}
