/**
 * Cache-backed issue-title resolver (PAN-6118) — a leaf module the event
 * store and the push classifier share, so neither imports the issue
 * service directly (keeps the dependency graph acyclic).
 */
import type { DomainEvent } from '@overdeck/contracts';
import { withIssueTitle, withSpokenIssueTitle } from '@overdeck/contracts';

export type IssueTitleResolver = (issueId: string) => string | null | undefined;

let registered: IssueTitleResolver | null = null;

/** Called once by startSharedIssueService; null unregisters (tests). */
export function registerCachedIssueTitleResolver(resolver: IssueTitleResolver | null): void {
  registered = resolver;
}

/** A resolver over the issue cache only — getTrackerIssue, never a tracker request (PAN-6118 NFR-1). */
export function issueTitleFromService(service: {
  getTrackerIssue(id: string): { title?: string } | null;
}): IssueTitleResolver {
  return (issueId) => service.getTrackerIssue(issueId.toUpperCase())?.title ?? null;
}

/** The cached title, trimmed; undefined when none is registered, none is cached, or the resolver throws. */
export function cachedIssueTitle(issueId: string): string | undefined {
  if (!registered) return undefined;
  try {
    return registered(issueId) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Stamp the title into activity.entry `message` / activity.tts `utterance`; every other event is returned as is. */
export function withActivityIssueTitle(
  event: Omit<DomainEvent, 'sequence'>,
  resolveTitle: (issueId: string) => string | null | undefined = cachedIssueTitle,
): Omit<DomainEvent, 'sequence'> {
  if (event.type !== 'activity.entry' && event.type !== 'activity.tts') return event;
  const payload = (event as Record<string, unknown>)['payload'];
  if (!payload || typeof payload !== 'object') return event;
  const record = payload as Record<string, unknown>;
  const issueId = record['issueId'];
  if (typeof issueId !== 'string' || issueId.length === 0) return event;

  const field = event.type === 'activity.entry' ? 'message' : 'utterance';
  const text = record[field];
  if (typeof text !== 'string') return event;

  let title: string | null | undefined;
  try {
    title = resolveTitle(issueId);
  } catch {
    return event;
  }
  if (!title) return event;

  const stamped = event.type === 'activity.entry' ? withIssueTitle(text, issueId, title) : withSpokenIssueTitle(text, issueId, title);
  if (stamped === text) return event;

  return { ...event, payload: { ...record, [field]: stamped } } as Omit<DomainEvent, 'sequence'>;
}
