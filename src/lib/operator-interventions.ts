import type { DomainEvent } from '@overdeck/contracts';
import { initEventStore } from '../dashboard/server/event-store.js';
import { getWorkspaceForIssue } from './workspaces/resolver.js';
import { recordDeliveryFact } from './cloister/delivery-facts.js';

export type OperatorInterventionKind = 'tell' | 'pause' | 'restart' | 'manual_edit' | 'deep_wipe' | 'unpause' | 'untroubled';

export interface OperatorInterventionInput {
  issueId: string;
  kind: OperatorInterventionKind;
  source: string;
  timestamp?: string;
}

/** PAN-1990 FR-15: additive workspaceId, populated when a workspace row exists for the issue. */
export function operatorInterventionEvent(input: OperatorInterventionInput): Omit<DomainEvent, 'sequence'> {
  return {
    type: 'operator.intervention',
    timestamp: input.timestamp ?? new Date().toISOString(),
    payload: {
      issueId: input.issueId,
      workspaceId: getWorkspaceForIssue(input.issueId)?.id,
      kind: input.kind,
      source: input.source,
    },
  } as Omit<DomainEvent, 'sequence'>;
}

/**
 * Append the `operator.intervention` event, then record an `intervention`
 * delivery fact (PAN-6519) for the intervention-free rate in Work → Analytics.
 * The fact write never throws.
 */
export async function appendOperatorInterventionEvent(input: OperatorInterventionInput): Promise<void> {
  const store = await initEventStore();
  const event = operatorInterventionEvent(input);
  await store.appendAsync(event);
  recordDeliveryFact({ issueId: input.issueId, kind: 'intervention', actor: input.kind, at: Date.parse(event.timestamp) });
}
