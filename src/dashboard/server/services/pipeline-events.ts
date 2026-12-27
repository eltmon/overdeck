/**
 * Pipeline notifier → domain events, so the frontend store updates on review
 * and test outcomes. PAN-3917: there is no `status_changed` variant, because
 * nothing stores a status to change.
 */
import type { DomainEvent } from '@overdeck/contracts';

import { noteMergeRefusal } from '../../../lib/cloister/merge-refusal-repair.js';
import { getIssueWorkspacePath } from '../../../lib/overdeck/issue-projects.js';
import { setPipelineHandler } from '../../../lib/pipeline-notifier.js';
import { getEventStore } from '../event-store.js';
import { refreshOnPipelineJournalEntry } from './issue-pr-refresh.js';

function append(type: DomainEvent['type'], payload: Record<string, unknown>): void {
  try {
    getEventStore().append({ type, timestamp: new Date().toISOString(), payload } as Omit<DomainEvent, 'sequence'>);
  } catch (err) {
    console.error(`[pipeline] Failed to append ${type} event:`, err);
  }
}

export function wirePipelineEvents(): void {
  setPipelineHandler((event) => {
    switch (event.type) {
      case 'review.approved':
      case 'test.passed':
        return append(event.type, { issueId: event.issueId });

      // The append-only pipeline journal (cloister/pipeline-journal.ts). The
      // entry is already durable in the workspace; this projects it into the
      // event stream so a live reader sees the action at the moment it happened.
      case 'pipeline.entry':
        append('pipeline.journal', { issueId: event.issueId, entry: event.entry });
        refreshOnPipelineJournalEntry(event.entry);
        if (event.entry.type === 'merge.failed' || event.entry.type === 'merge.retrying') noteMergeRefusal(event.issueId, getIssueWorkspacePath(event.issueId));
        return;

      // PAN-915 — task_queued surfaces "review-agent dispatched" before the
      // first SQLite mutation lands. Maps to pipeline.review-started so the
      // kanban card flips to "review in progress" immediately.
      case 'task_queued':
        if (event.specialist === 'review-agent') append('pipeline.review-started', { issueId: event.issueId });
        else if (event.specialist === 'test-agent') append('pipeline.test-started', { issueId: event.issueId });
        return;

      // PAN-915 — reviewer-level lifecycle events. Drives event-driven
      // reviewSubStatuses in the read model so the dashboard reflects per-role
      // status the instant a reviewer is dispatched or finishes.
      case 'reviewer_started':
        return append('review.reviewer_started', { issueId: event.issueId, role: event.role, sessionName: event.sessionName });

      case 'reviewer_completed':
        return append('review.reviewer_completed', { issueId: event.issueId, role: event.role });

      case 'reviewer_timed_out': {
        const { issueId, role, sessionName, attempt, maxRetries, willRetry } = event;
        return append('review.specialist.timed_out', { issueId, role, sessionName, attempt, maxRetries, willRetry });
      }

      case 'coordinator_started':
        return append('review.coordinator_started', { issueId: event.issueId, sessionName: event.sessionName });

      case 'coordinator_died':
        return append('review.coordinator.died', { issueId: event.issueId, sessionName: event.sessionName, reason: event.reason });
    }
  });
}
