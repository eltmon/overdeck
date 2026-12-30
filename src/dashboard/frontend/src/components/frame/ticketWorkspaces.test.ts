/**
 * PAN-7130: the row-signal rules — blue only with a live agent, and unknown
 * when the tracker never answered and there is nothing else to show. These are unit tests of the pure summary function; the rendered
 * row (TicketWorkspacesList.test.tsx) and the browser spec
 * (tests/ticket-workspace.spec.ts) cover the same rule end to end.
 */
import { describe, expect, it } from 'vitest';
import type { EpicSummary } from '@overdeck/contracts';

import { groupTicketWorkspaces, nestEpics, shownEpicTickets, ticketWorkspaceSummary, type NestEpicsInput, type SectionRow, type TicketSignal } from './ticketWorkspaces';
import type { WorkspaceRegistryRow } from './workspaceRows';

function ticket(overrides: Partial<WorkspaceRegistryRow> = {}): WorkspaceRegistryRow {
  return {
    id: 'ws-1', projectId: 'demo', kind: 'issue', origin: 'pipeline', name: 'feature-pan-1',
    issueId: 'PAN-1', isFavorite: false, isArchived: false, title: null, lastAccessedAt: 0,
    ...overrides,
  };
}

describe('signalFor via ticketWorkspaceSummary (PAN-7130)', () => {
  it.each<[string, WorkspaceRegistryRow['pipeline'], TicketSignal]>([
    ['a live agent works', { state: 'working', agentLive: true }, { tone: 'info' }],
    ['commits and no agent', { state: 'working' }, { tone: 'muted' }],
    ['no tracker answer, no agent, no open PR', { state: 'backlog', trackerUnknown: true }, { tone: 'muted', unknown: true }],
    ['no tracker answer, a live agent', { state: 'working', trackerUnknown: true, agentLive: true }, { tone: 'info' }],
    ['no tracker answer, an open PR', { state: 'in-review', trackerUnknown: true, pr: { checks: 'pending', reviewState: 'review-requested', mergeable: null, merged: false } }, { tone: 'muted' }],
    ['planned', { state: 'planned' }, { tone: 'muted' }],
    ['no badge at all', undefined, { tone: 'muted', unknown: true }],
    ['closed, and no tracker answer', { state: 'closed', trackerUnknown: true }, { tone: 'muted' }],
    ['an open question, and no tracker answer', { state: 'backlog', trackerUnknown: true, attention: 'needs-you' }, { tone: 'warning', needsYou: true }],
    ['a stuck agent', { state: 'working', agentLive: true, attention: 'stuck' }, { tone: 'destructive' }],
    ['failing checks', { state: 'in-review', pr: { checks: 'red', reviewState: 'none', mergeable: true, merged: false } }, { tone: 'destructive' }],
    ['changes requested', { state: 'changes-requested' }, { tone: 'warning' }],
    ['a PR that can merge', { state: 'ready', pr: { checks: 'green', reviewState: 'approved', mergeable: true, merged: false } }, { tone: 'warning' }],
  ])('%s', (_name, pipeline, signal) => {
    expect(ticketWorkspaceSummary(ticket({ pipeline })).signal).toEqual(signal);
  });
});

describe('nestEpics (PAN-7139)', () => {
  const work = (key: string, lastAccessedAt = 0, over: Partial<WorkspaceRegistryRow> = {}) =>
    ticket({ id: `ws-${key}`, issueId: key, gathered: true, lastAccessedAt, pipeline: { state: 'in-review' }, ...over });
  const epic = (key: string, ticketKeys: string[] | null, over: Partial<EpicSummary> = {}): EpicSummary => ({
    key, id: 1, title: null, url: null, tracker: 'jira', finished: false, counts: null, needed: null, signal: null, ticketKeys, readAt: null, waits: [], ...over,
  });
  const nest = (rows: WorkspaceRegistryRow[], epics: EpicSummary[], over: Partial<NestEpicsInput> = {}) =>
    nestEpics({ groups: groupTicketWorkspaces(rows, over.project?.key), epics, openedAt: {}, rows, ...over });
  /** `A-1(A-2,A-3)` for an epic with its tickets, the key for a ticket. */
  const names = (entries: SectionRow[]) => entries.map((entry) => (entry.type === 'epic' ? `${entry.epic.key}(${entry.tickets.map((row) => row.issueId).join()})` : entry.row.issueId));

  it('puts active tickets under their epic, in any letter case, and takes them out of the list', () => {
    const sections = nest([work('A-2', 5), work('b-9', 9), work('A-3', 7)], [epic('A-1', ['a-2', 'A-3', 'A-4'])]);
    expect(names(sections.active)).toEqual(['b-9', 'A-1(A-3,A-2)']);
    expect(sections.activeTickets).toBe(3);
  });

  it('choose-homes-ui.ac4: a shared prefix does not list an epic all of whose tickets live in another project (PAN-7807)', () => {
    const elsewhere = new Set(['A-1', 'A-2', 'A-4']);
    const project = { key: 'demo2', prefixes: ['A'], isElsewhere: (id: string) => elsewhere.has(id) };
    expect(names(nest([], [epic('A-1', ['A-2']), epic('A-4', ['A-5'])], { project }).active)).toEqual(['A-4()']);
  });

  it('gives a ticket of two epics to the one opened last, else to the first in the server\'s order', () => {
    const epics = [epic('A-1', ['A-9']), epic('B-1', ['A-9'])];
    expect(names(nest([work('A-9', 5)], epics).active)).toEqual(['A-1(A-9)', 'B-1()']);
    expect(names(nest([work('A-9', 5)], epics, { openedAt: { 'A-1': 10, 'B-1': 20 } }).active)).toEqual(['B-1(A-9)', 'A-1()']);
  });

  it('orders by the later of an epic\'s opening and its newest ticket', () => {
    const rows = [work('A-2', 50), work('T-1', 40), work('T-2', 10)];
    const epics = [epic('B-1', null), epic('C-1', []), epic('A-1', ['A-2'])];
    expect(names(nest(rows, epics, { openedAt: { 'A-1': 5, 'C-1': 30 } }).active)).toEqual(['A-1(A-2)', 'T-1', 'C-1()', 'T-2', 'B-1()']);
  });

  it('moves a finished epic to Finished and gives its active tickets back; a finished ticket never nests', () => {
    const rows = [work('A-2', 5), work('B-2', 4), work('B-3', 3, { pipeline: { state: 'merged' } })];
    const sections = nest(rows, [epic('A-1', ['A-2'], { finished: true }), epic('B-1', ['B-2', 'B-3'])]);
    expect(names(sections.active)).toEqual(['A-2', 'B-1(B-2)']);
    expect(names(sections.finished)).toEqual(['B-3', 'A-1()']);
  });

  it('in one-project mode keeps an epic whose ticket spans the project, or whose key or ticket has its prefix', () => {
    const rows = [work('A-2', 5, { projectId: 'other', memberProjects: ['other', 'web'] }), work('Z-2', 5, { projectId: 'other' })];
    const epics = [epic('A-1', ['A-2']), epic('US7', []), epic('Q-1', ['web-5']), epic('Z-1', ['Z-2']), epic('Y-1', null)];
    const project = { key: 'web', prefixes: ['WEB', 'US'] };
    expect(names(nest(rows, epics, { project }).active)).toEqual(['A-1(A-2)', 'US7()', 'Q-1()']);
  });

  it('shows four tickets of an epic, and the one on screen always', () => {
    const tickets = ['A', 'B', 'C', 'D', 'E', 'F'].map((name) => work(`${name}-1`));
    const shown = (onScreen: string | null) => {
      const result = shownEpicTickets(tickets, onScreen);
      return [result.shown.map((row) => row.issueId).join(' '), result.more];
    };
    expect(shown(null)).toEqual(['A-1 B-1 C-1 D-1', 2]);
    expect(shown('ws-B-1')).toEqual(['A-1 B-1 C-1 D-1', 2]);
    expect(shown('ws-F-1')).toEqual(['A-1 B-1 C-1 F-1', 2]);
    expect(shown('ticket:e-1')).toEqual(['A-1 B-1 C-1 E-1', 2]);
    expect(shownEpicTickets(tickets.slice(0, 2), null)).toMatchObject({ more: 0 });
  });
});
