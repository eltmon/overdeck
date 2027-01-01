/**
 * Broadcast filter + DomainEvent validation for the dashboard RPC streams,
 * run once per emitted StoredEvent for all subscribers (PAN-6439). An event
 * missing from the contracts union must never reach RPC encode: one bad
 * event fails the encode and kills the subscription for every client
 * (PAN-2225 failure class). Drop it loudly instead — once, not per client.
 */
import { Schema } from 'effect';
import { DomainEvent as DomainEventSchema, type DomainEvent } from '@overdeck/contracts';

import { resolveProjectFromIssueSync } from '../../lib/projects.js';
import type { StoredEvent } from './event-store.js';
import { shouldBroadcastDashboardEvent } from './services/agent-output-stream.js';

const isKnownDomainEvent = Schema.is(DomainEventSchema);
const sharedCache = new WeakMap<StoredEvent, DomainEvent | null>();

export function storedToDomainEvent(stored: StoredEvent): DomainEvent {
  return { type: stored.type, sequence: stored.sequence, timestamp: stored.timestamp, payload: stored.payload } as DomainEvent;
}

export interface ValidateBroadcastOptions {
  readonly validate?: (event: unknown) => event is DomainEvent;
  readonly cache?: WeakMap<StoredEvent, DomainEvent | null>;
}

/**
 * The DomainEvent to broadcast for `stored`, or null when it is not broadcast
 * or fails validation. The EventStore emits one StoredEvent object to every
 * subscriber, so the answer is cached per object.
 */
export function validateBroadcastDomainEvent(stored: StoredEvent, options: ValidateBroadcastOptions = {}): DomainEvent | null {
  const cache = options.cache ?? sharedCache;
  if (cache.has(stored)) return cache.get(stored) ?? null;
  let result: DomainEvent | null = null;
  if (shouldBroadcastDashboardEvent(stored)) {
    const candidate = storedToDomainEvent(stored);
    if ((options.validate ?? isKnownDomainEvent)(candidate)) {
      result = candidate;
    } else {
      console.error(
        `[ws-rpc] dropping domain event that fails DomainEvent schema validation — add it to the contracts union: type=${String(stored.type)} seq=${String(stored.sequence)}`,
      );
    }
  }
  cache.set(stored, result);
  return result;
}

/**
 * Whether one subscriber of the domain event stream gets this event. Two event types go only to a page that
 * asked for them in its subscribe payload: `needs_you.changed` (PAN-7177) and the planned restart notice (PAN-8411).
 */
export function wantsDomainEvent(
  event: DomainEvent | null,
  input: { readonly needsYou?: boolean; readonly restartNotice?: boolean },
): event is DomainEvent {
  if (event === null) return false;
  if (event.type === 'needs_you.changed') return input.needsYou === true;
  if (event.type === 'dashboard.lifecycle_started') return input.restartNotice === true;
  return true;
}

/** Whether the project, given by its key or name, is the one the issue runs in: for a shared prefix its home (PAN-7807). */
export function issueBelongsToProject(issueId: string, project: string): boolean {
  const own = resolveProjectFromIssueSync(issueId);
  return own !== null && (own.projectKey === project || own.projectName === project);
}
