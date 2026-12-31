/**
 * PAN-8036: the two force rows at the end of Danger, in the menus of an open issue. They are no entries of the registry
 * (`lib/issueActions.ts`), because an entry shows in the menu of every list row.
 */
import { useQueryClient } from '@tanstack/react-query';
import { requestForceApprove, requestForceMerge, useForcePending } from '../../lib/issueForce';
import { useConfirm } from '../DialogProvider';
import type { IssueActionMenuPrimitives } from './menuPrimitives';

export function ForceItems({ issueId, primitives: { DestructiveItem } }: { issueId: string; primitives: IssueActionMenuPrimitives }) {
  const deps = { queryClient: useQueryClient(), confirm: useConfirm() };
  const pending = useForcePending(issueId);
  return (
    <>
      <DestructiveItem
        disabled={pending}
        title="Approve the pull request without the review by Overdeck."
        data-testid="force-approve"
        onActivate={() => { void requestForceApprove(deps, issueId); }}
      >
        Force approve…
      </DestructiveItem>
      <DestructiveItem
        disabled={pending}
        title="Merge the pull request without the review and the tests of Overdeck."
        data-testid="force-merge"
        onActivate={() => { void requestForceMerge(deps, issueId); }}
      >
        Force merge…
      </DestructiveItem>
    </>
  );
}
