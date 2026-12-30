/**
 * PAN-6397 FR-11: the Pickup section at the top of a backlog row's
 * right-click menu. Release (sets `ready` and `released`, so the issue starts
 * in its turn), Park and Unpark. They are menu items here, not entries in
 * `lib/issueActions.ts`, because only a backlog row knows its pickup facts
 * (PRD D-5). The label route needs the admin scope, so agents cannot release.
 */
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ContextMenuItem, ContextMenuLabel } from '../../shared/ContextMenu';
import { postPickupLabels } from '../pickupLabelAnswer';
import type { PickupFacts } from '../pickupStatus';
import type { BacklogGroupKey } from './rowStatus';

export type PickupLabelBody = { ready?: boolean; released?: boolean; parked?: boolean; objection?: boolean; blocksMain?: boolean };

function successText(issueId: string, body: PickupLabelBody): string {
  if (body.released) return `${issueId} is released and starts in its turn`;
  if (body.parked === true) return `${issueId} is parked`;
  if (body.objection === false) return `The objection to ${issueId} is dismissed`;
  if (body.blocksMain !== undefined) return body.blocksMain ? `${issueId} blocks main and merges on its own` : `${issueId} no longer blocks main`;
  return `${issueId} is no longer parked`;
}

/** Write the pickup labels of one issue, toast the outcome, and refresh the sequence. */
export async function writePickupLabels(queryClient: QueryClient, issueId: string, body: PickupLabelBody): Promise<boolean> {
  const answer = await postPickupLabels(issueId, body);
  if (!answer.ok) {
    toast.error(answer.error);
    return false;
  }
  if (answer.note) toast.success(successText(issueId, body), { description: answer.note });
  else toast.success(successText(issueId, body));
  void queryClient.invalidateQueries({ queryKey: ['backlog-sequence'] });
  void queryClient.invalidateQueries({ queryKey: ['backlog-issue-state', issueId] });
  return true;
}

export interface BacklogPickupMenuItemsProps {
  issueId: string;
  group: BacklogGroupKey;
  facts: PickupFacts;
}

export function BacklogPickupMenuItems({ issueId, group, facts }: BacklogPickupMenuItemsProps) {
  const queryClient = useQueryClient();
  const write = (body: PickupLabelBody) => { void writePickupLabels(queryClient, issueId, body); };
  const canPark = !facts.parked && !facts.vetoed && !facts.epic;
  return (
    <>
      <ContextMenuLabel>Pickup</ContextMenuLabel>
      {group === 'notReleased' && (
        <ContextMenuItem data-testid="pickup-release" onSelect={() => write({ ready: true, released: true })}>
          Release, start in its turn
        </ContextMenuItem>
      )}
      {canPark && (
        <ContextMenuItem data-testid="pickup-park" onSelect={() => write({ parked: true })}>
          Park
        </ContextMenuItem>
      )}
      {facts.parked && (
        <ContextMenuItem data-testid="pickup-unpark" onSelect={() => write({ parked: false })}>
          Unpark
        </ContextMenuItem>
      )}
    </>
  );
}
