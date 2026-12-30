/**
 * PAN-6397 FR-11: the Pickup section at the top of a backlog row's
 * right-click menu. Release (sets `ready` and `released`, so the issue starts
 * in its turn), Park and Unpark. They are menu items here, not entries in
 * `lib/issueActions.ts`, because only a backlog row knows its pickup facts
 * (PRD D-5). The label route needs the admin scope, so agents cannot release.
 */
import { useQueryClient } from '@tanstack/react-query';
import { ContextMenuItem, ContextMenuLabel } from '../../shared/ContextMenu';
import type { PickupFacts } from '../pickupStatus';
import { writePickupLabels, type PickupLabelBody } from '../pickupWrites';
import type { BacklogGroupKey } from './rowStatus';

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
