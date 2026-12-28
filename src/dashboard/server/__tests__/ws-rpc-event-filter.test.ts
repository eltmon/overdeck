/**
 * PAN-6439 FR-8 — each emitted StoredEvent is broadcast-filtered and
 * schema-validated once for every WebSocket subscriber, and a rejected event
 * logs once, not once per client.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DomainEvent } from '@overdeck/contracts';

import type { StoredEvent } from '../event-store.js';
import { issueBelongsToProject, validateBroadcastDomainEvent } from '../ws-rpc-event-filter.js';
import { seedSharedPrefix } from '../../../../tests/helpers/shared-prefix.js';

function stored(type: string, sequence = 1): StoredEvent {
  return { type, sequence, timestamp: '2026-12-12T00:00:00.000Z', payload: { agentId: 'agent-pan-1' } } as StoredEvent;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('validateBroadcastDomainEvent', () => {
  it('validates one StoredEvent object once across repeated calls', () => {
    const validate = vi.fn((_event: unknown): _event is DomainEvent => true);
    const cache = new WeakMap<StoredEvent, DomainEvent | null>();
    const event = stored('agent.activity_changed');

    const results = Array.from({ length: 10 }, () => validateBroadcastDomainEvent(event, { validate, cache }));

    expect(validate).toHaveBeenCalledTimes(1);
    expect(results[0]).toMatchObject({ type: 'agent.activity_changed', sequence: 1 });
    for (const result of results) expect(result).toBe(results[0]);
  });

  it('validates two distinct objects with equal content separately', () => {
    const validate = vi.fn((_event: unknown): _event is DomainEvent => true);
    const cache = new WeakMap<StoredEvent, DomainEvent | null>();

    validateBroadcastDomainEvent(stored('agent.activity_changed'), { validate, cache });
    validateBroadcastDomainEvent(stored('agent.activity_changed'), { validate, cache });

    expect(validate).toHaveBeenCalledTimes(2);
  });

  it('drops agent.output_received without validating or logging', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const validate = vi.fn((_event: unknown): _event is DomainEvent => true);

    const result = validateBroadcastDomainEvent(stored('agent.output_received'), { validate, cache: new WeakMap() });

    expect(result).toBeNull();
    expect(validate).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('drops a rejected event and logs it once across five calls', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const validate = vi.fn((_event: unknown): _event is DomainEvent => false);
    const cache = new WeakMap<StoredEvent, DomainEvent | null>();
    const event = stored('not.in.the.union', 7);

    const results = Array.from({ length: 5 }, () => validateBroadcastDomainEvent(event, { validate, cache }));

    expect(results).toEqual([null, null, null, null, null]);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('type=not.in.the.union seq=7');
  });

  it('accepts a real contracts event with the default validator', () => {
    const event = {
      type: 'agent.activity_changed',
      sequence: 3,
      timestamp: '2026-12-12T00:00:00.000Z',
      payload: { agentId: 'agent-pan-1', activity: 'working' },
    } as StoredEvent;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(validateBroadcastDomainEvent(event, { cache: new WeakMap() })).toMatchObject({ type: 'agent.activity_changed' });
  });

  it('passes an activity.entry with object details through the default validator without logging (PAN-6483)', () => {
    const event = {
      type: 'activity.entry',
      sequence: 4,
      timestamp: '2026-12-12T00:00:00.000Z',
      payload: {
        id: 'act-1',
        source: 'resources',
        level: 'warn',
        message: 'CPU spike',
        details: { category: 'resources', targetKind: 'host-process', targetId: 'python3' },
      },
    } as StoredEvent;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = validateBroadcastDomainEvent(event, { cache: new WeakMap() });
    expect(result).not.toBeNull();
    expect(result).toMatchObject({ payload: { details: { targetId: 'python3' } } });
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('issueBelongsToProject (PAN-7807)', () => {
  it('gives a ticket of a shared prefix to its home only, and names projects by key or name', () => {
    const cleanup = seedSharedPrefix({ monolith: { issue_prefix: 'ACME', name: 'Monolith' }, 'shared-lib': { issue_prefix: 'ACME' }, solo: { issue_prefixes: ['US', 'DE'] }, plain: {} }, { 'ACME-3': 'monolith' });
    try {
      const of = (issue: string) => ['monolith', 'Monolith', 'shared-lib', 'solo', 'plain'].filter((project) => issueBelongsToProject(issue, project));
      expect(of('ACME-3')).toEqual(['monolith', 'Monolith']);
      expect(of('ACME-7')).toEqual([]);
      expect(of('US100')).toEqual(['solo']);
      expect(of('PLAIN-1')).toEqual(['plain']);
    } finally {
      cleanup();
    }
  });
});
