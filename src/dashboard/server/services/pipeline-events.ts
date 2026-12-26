/**
 * Pipeline notifier → domain events, so the frontend store updates on review
 * and test outcomes. PAN-3917: there is no `status_changed` variant, because
 * nothing stores a status to change.
 */
import { setPipelineHandler } from '../../../lib/pipeline-notifier.js';
import { getEventStore } from '../event-store.js';
import { refreshOnPipelineJournalEntry } from './issue-pr-refresh.js';

export function wirePipelineEvents(): void {
  setPipelineHandler((event) => {
    switch (event.type) {
      case 'review.approved':
      case 'test.passed': {
        try {
          const es = getEventStore();
          es.append({
            type: event.type,
            timestamp: new Date().toISOString(),
            payload: { issueId: event.issueId },
          } as any);
        } catch (err) {
          console.error(`[pipeline] Failed to append ${event.type} event:`, err);
        }
        return;
      }

      // The append-only pipeline journal (cloister/pipeline-journal.ts). The
      // entry is already durable in the workspace; this projects it into the
      // event stream so a live reader sees the action at the moment it happened.
      case 'pipeline.entry': {
        try {
          const es = getEventStore();
          es.append({
            type: 'pipeline.journal',
            timestamp: new Date().toISOString(),
            payload: { issueId: event.issueId, entry: event.entry },
          } as any);
        } catch (err) {
          console.error('[pipeline] Failed to append pipeline.journal event:', err);
        }
        refreshOnPipelineJournalEntry(event.entry);
        return;
      }

      // PAN-915 — task_queued surfaces "review-agent dispatched" before the
      // first SQLite mutation lands. Maps to pipeline.review-started so the
      // kanban card flips to "review in progress" immediately.
      case 'task_queued': {
        try {
          const es = getEventStore();
          if (event.specialist === 'review-agent') {
            es.append({
              type: 'pipeline.review-started',
              timestamp: new Date().toISOString(),
              payload: { issueId: event.issueId },
            } as any);
          } else if (event.specialist === 'test-agent') {
            es.append({
              type: 'pipeline.test-started',
              timestamp: new Date().toISOString(),
              payload: { issueId: event.issueId },
            } as any);
          }
        } catch (err) {
          console.error('[pipeline] Failed to append task_queued event:', err);
        }
        return;
      }

      // PAN-915 — reviewer-level lifecycle events. Drives event-driven
      // reviewSubStatuses in the read model so the dashboard reflects per-role
      // status the instant a reviewer is dispatched or finishes.
      case 'reviewer_started': {
        try {
          const es = getEventStore();
          es.append({
            type: 'review.reviewer_started',
            timestamp: new Date().toISOString(),
            payload: {
              issueId: event.issueId,
              role: event.role,
              sessionName: event.sessionName,
            },
          } as any);
        } catch (err) {
          console.error('[pipeline] Failed to append reviewer_started event:', err);
        }
        return;
      }

      case 'reviewer_completed': {
        try {
          const es = getEventStore();
          es.append({
            type: 'review.reviewer_completed',
            timestamp: new Date().toISOString(),
            payload: { issueId: event.issueId, role: event.role },
          } as any);
        } catch (err) {
          console.error('[pipeline] Failed to append reviewer_completed event:', err);
        }
        return;
      }

      case 'reviewer_timed_out': {
        try {
          const es = getEventStore();
          es.append({
            type: 'review.specialist.timed_out',
            timestamp: new Date().toISOString(),
            payload: {
              issueId: event.issueId,
              role: event.role,
              sessionName: event.sessionName,
              attempt: event.attempt,
              maxRetries: event.maxRetries,
              willRetry: event.willRetry,
            },
          } as any);
        } catch (err) {
          console.error('[pipeline] Failed to append reviewer_timed_out event:', err);
        }
        return;
      }

      case 'coordinator_started': {
        try {
          const es = getEventStore();
          es.append({
            type: 'review.coordinator_started',
            timestamp: new Date().toISOString(),
            payload: { issueId: event.issueId, sessionName: event.sessionName },
          } as any);
        } catch (err) {
          console.error('[pipeline] Failed to append coordinator_started event:', err);
        }
        return;
      }

      case 'coordinator_died': {
        try {
          const es = getEventStore();
          es.append({
            type: 'review.coordinator.died',
            timestamp: new Date().toISOString(),
            payload: { issueId: event.issueId, sessionName: event.sessionName, reason: event.reason },
          } as any);
        } catch (err) {
          console.error('[pipeline] Failed to append coordinator_died event:', err);
        }
        return;
      }
    }
  });
}
