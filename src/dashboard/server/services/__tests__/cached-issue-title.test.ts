/** PAN-6118 WI-2: the cache-backed issue-title resolver leaf module. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DomainEvent } from '@overdeck/contracts';

import {
  cachedIssueTitle,
  issueTitleFromService,
  registerCachedIssueTitleResolver,
  withActivityIssueTitle,
} from '../cached-issue-title.js';

afterEach(() => registerCachedIssueTitleResolver(null));

describe('cachedIssueTitle', () => {
  it('returns undefined when nothing is registered', () => {
    expect(cachedIssueTitle('PAN-6038')).toBeUndefined();
  });

  it('returns undefined when the registered resolver throws', () => {
    registerCachedIssueTitleResolver(() => {
      throw new Error('boom');
    });
    expect(cachedIssueTitle('PAN-6038')).toBeUndefined();
  });

  it('returns the registered title', () => {
    registerCachedIssueTitleResolver(() => 'Browser stream protocol');
    expect(cachedIssueTitle('PAN-6038')).toBe('Browser stream protocol');
  });
});

describe('issueTitleFromService', () => {
  it('reads only getTrackerIssue, never another service method', () => {
    const service = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'getTrackerIssue') {
            return (id: string) => ({ title: `title for ${id}` });
          }
          throw new Error(`unexpected property access: ${String(prop)}`);
        },
      },
    ) as { getTrackerIssue(id: string): { title?: string } | null };

    const resolver = issueTitleFromService(service);
    expect(resolver('PAN-6038')).toBe('title for PAN-6038');
  });
});

describe('withActivityIssueTitle', () => {
  it('stamps an activity.entry message', () => {
    const event = {
      type: 'activity.entry',
      timestamp: '2026-12-05T00:00:00.000Z',
      payload: {
        id: 'e1',
        source: 'test',
        level: 'info',
        message: 'Verification failed for PAN-6038 at typecheck',
        issueId: 'PAN-6038',
      },
    } as unknown as Omit<DomainEvent, 'sequence'>;

    const result = withActivityIssueTitle(event, () => 'Browser stream protocol');
    expect((result as { payload: { message: string } }).payload.message).toBe(
      'Verification failed for PAN-6038 (Browser stream protocol) at typecheck',
    );
  });

  it('stamps an activity.tts utterance', () => {
    const event = {
      type: 'activity.tts',
      timestamp: '2026-12-05T00:00:00.000Z',
      payload: {
        id: 't1',
        utterance: 'pan 6038 has been merged',
        issueId: 'PAN-6038',
      },
    } as unknown as Omit<DomainEvent, 'sequence'>;

    const result = withActivityIssueTitle(event, () => 'Browser stream protocol');
    expect((result as { payload: { utterance: string } }).payload.utterance).toBe(
      'pan 6038, Browser stream protocol, has been merged',
    );
  });

  it('returns a non-activity event unchanged without calling the resolver', () => {
    const resolver = vi.fn(() => 'Browser stream protocol');
    const event = {
      type: 'agent.enrichment_changed',
      timestamp: '2026-12-05T00:00:00.000Z',
      payload: { issueId: 'PAN-6038' },
    } as unknown as Omit<DomainEvent, 'sequence'>;

    const result = withActivityIssueTitle(event, resolver);
    expect(result).toBe(event);
    expect(resolver).not.toHaveBeenCalled();
  });

  it('returns the event unchanged when the resolver throws', () => {
    const event = {
      type: 'activity.entry',
      timestamp: '2026-12-05T00:00:00.000Z',
      payload: {
        id: 'e1',
        source: 'test',
        level: 'info',
        message: 'Verification failed for PAN-6038 at typecheck',
        issueId: 'PAN-6038',
      },
    } as unknown as Omit<DomainEvent, 'sequence'>;

    const result = withActivityIssueTitle(event, () => {
      throw new Error('boom');
    });
    expect(result).toBe(event);
  });

  it('returns the event unchanged when the resolver returns null', () => {
    const event = {
      type: 'activity.entry',
      timestamp: '2026-12-05T00:00:00.000Z',
      payload: {
        id: 'e1',
        source: 'test',
        level: 'info',
        message: 'Verification failed for PAN-6038 at typecheck',
        issueId: 'PAN-6038',
      },
    } as unknown as Omit<DomainEvent, 'sequence'>;

    const result = withActivityIssueTitle(event, () => null);
    expect(result).toBe(event);
  });
});
