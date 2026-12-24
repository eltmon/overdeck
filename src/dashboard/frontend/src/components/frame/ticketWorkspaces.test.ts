/**
 * PAN-7130: the row-signal wording rules — "Agent working" only with a live
 * agent, "Unmerged commits" for a branch ahead of main with none, and
 * "Status unknown" when the tracker never answered and there is nothing else
 * to show. These are unit tests of the pure summary function; the rendered
 * row (TicketWorkspacesList.test.tsx) and the browser spec
 * (tests/ticket-workspace.spec.ts) cover the same rule end to end.
 */
import { describe, expect, it } from 'vitest';

import { ticketWorkspaceSummary } from './ticketWorkspaces';
import type { WorkspaceRegistryRow } from './workspaceRows';

function ticket(overrides: Partial<WorkspaceRegistryRow> = {}): WorkspaceRegistryRow {
  return {
    id: 'ws-1', projectId: 'demo', kind: 'issue', origin: 'pipeline', name: 'feature-pan-1',
    issueId: 'PAN-1', isFavorite: false, isArchived: false, title: null, lastAccessedAt: 0,
    ...overrides,
  };
}

describe('signalFor via ticketWorkspaceSummary (PAN-7130)', () => {
  it('(ac2) "Agent working" only with agentLive true, "Unmerged commits" otherwise', () => {
    const live = ticket({ pipeline: { state: 'working', agentLive: true } });
    const noAgent = ticket({ pipeline: { state: 'working' } });
    expect(ticketWorkspaceSummary(live).signal).toEqual({ tone: 'info', text: 'Agent working' });
    expect(ticketWorkspaceSummary(noAgent).signal).toEqual({ tone: 'muted', text: 'Unmerged commits' });
  });

  it('(ac1 wording) an unknown tracker with no live agent and no unmerged PR reads Status unknown', () => {
    const unknown = ticket({ pipeline: { state: 'backlog', trackerUnknown: true } });
    expect(ticketWorkspaceSummary(unknown).signal).toEqual({ tone: 'muted', text: 'Status unknown' });
  });

  it('(ac3 wording) an unknown tracker with a live agent reads Agent working, not Status unknown', () => {
    const unknownButLive = ticket({ pipeline: { state: 'working', trackerUnknown: true, agentLive: true } });
    expect(ticketWorkspaceSummary(unknownButLive).signal).toEqual({ tone: 'info', text: 'Agent working' });
  });

  it('(ac3 wording) an unknown tracker with an unmerged PR reads its normal PR-based signal, not Status unknown', () => {
    const unknownWithPr = ticket({
      pipeline: { state: 'in-review', trackerUnknown: true, pr: { checks: 'pending', reviewState: 'review-requested', mergeable: null, merged: false } },
    });
    expect(ticketWorkspaceSummary(unknownWithPr).signal).toEqual({ tone: 'muted', text: 'Checks running' });
  });

  it('reads Status unknown with no badge at all, as before', () => {
    expect(ticketWorkspaceSummary(ticket()).signal).toEqual({ tone: 'muted', text: 'Status unknown' });
  });

  it('a finished ticket keeps Merged/Closed wording, never Status unknown even with an unknown tracker', () => {
    const closed = ticket({ pipeline: { state: 'closed', trackerUnknown: true } });
    expect(ticketWorkspaceSummary(closed).signal).toEqual({ tone: 'muted', text: 'Closed' });
  });

  it('an open operator decision reads Needs you even with an unknown tracker and no live agent', () => {
    const needsYou = ticket({ pipeline: { state: 'backlog', trackerUnknown: true, attention: 'needs-you' } });
    expect(ticketWorkspaceSummary(needsYou).signal).toEqual({ tone: 'warning', text: 'Needs you' });
  });
});
