import { describe, expect, it } from 'vitest';

import type { Conversation } from '../components/CommandDeck/conversation-types';
import { issueBuildersOf } from './issueBuilders';

let nextId = 1;
function row(name: string, over: Partial<Conversation> = {}): Conversation {
  return {
    id: nextId++, name, tmuxSession: `conv-${name}`, status: 'active', cwd: '/w', issueId: null, createdAt: '2026-12-01T00:00:00.000Z',
    endedAt: null, lastAttachedAt: null, sessionAlive: true, isWorking: true, title: null, ...over,
  };
}
const on = (issueId: string, at = '2026-12-27T08:00:00.000Z', by: 'commits' | 'pull-request' | 'issue' = 'commits') => ({ issueId, at, by });
const WORKED = [on('PAN-1')];

describe('issueBuildersOf (PAN-7562)', () => {
  it('names a working conversation by its title, with a link by its row id', () => {
    const conversation = row('20261224-41cb', { title: 'Fix login', workedIssues: WORKED });
    expect(issueBuildersOf([conversation])).toEqual({
      'PAN-1': { kind: 'building', name: 'Fix login', href: `/conv/${conversation.id}`, hint: 'Fix login is building it.', onlyLinked: false },
    });
    expect(issueBuildersOf([row('20261224-41cb', { workedIssues: WORKED })])['PAN-1']!.name).toBe('20261224-41cb');
  });

  it.each<[string, Partial<Conversation>, string | null, string?]>([
    ['works', {}, 'building', 'c is building it.'],
    ['compacts', { isWorking: false, compacting: true }, 'building', 'c is building it.'],
    ['waits for its own background task', { isWorking: false, runningBackgroundTaskCount: 1 }, 'building', 'c is building it.'],
    ['is idle', { isWorking: false }, 'waiting', 'c has stopped for now.'],
    ['is stuck', { stalledSince: '2026-12-27T08:00:00.000Z' }, 'waiting', 'c has stopped for now.'],
    ['asks something', { pendingInputCount: 1 }, 'waiting', 'c waits for an answer.'],
    ['ended', { sessionAlive: false, isWorking: false, status: 'ended' }, null],
    ['failed to start', { spawnError: 'no quota' }, null],
    ['is on an offline machine', { origin: 'linked', machineState: 'offline', pendingInputCount: 1 }, null],
  ])('a conversation that %s', (_name, over, kind, hint) => {
    const builder = issueBuildersOf([row('c', { ...over, workedIssues: WORKED })])['PAN-1'];
    expect(builder?.kind ?? null).toBe(kind);
    if (hint) expect(builder!.hint).toBe(hint);
  });

  it('waits on the issue it left, and says which one it works on now', () => {
    const builders = issueBuildersOf([row('c', { workedIssues: [on('PAN-2'), on('PAN-1', '2026-12-26T08:00:00.000Z', 'issue')] })]);
    expect(builders['PAN-2']).toMatchObject({ kind: 'building', onlyLinked: false });
    expect(builders['PAN-1']).toMatchObject({ kind: 'waiting', hint: 'c works on PAN-2 now.', onlyLinked: true });
  });

  it('prefers who builds, then who waits on this issue, then who left it; among equals the newest', () => {
    const left = row('left', { workedIssues: [on('PAN-9', '2026-12-27T11:00:00.000Z'), on('PAN-1', '2026-12-27T10:00:00.000Z')] });
    const old = row('old', { isWorking: false, workedIssues: [on('PAN-1', '2026-12-27T07:00:00.000Z')] });
    const idle = row('idle', { isWorking: false, workedIssues: [on('PAN-1', '2026-12-27T08:00:00.000Z')] });
    const works = row('works', { workedIssues: [on('PAN-1', '2026-12-27T06:00:00.000Z')] });
    const nameOf = (rows: Conversation[]) => issueBuildersOf(rows)['PAN-1']!.name;
    expect(nameOf([left, old, idle, works])).toBe('works');
    expect(nameOf([left, old, idle])).toBe('idle');
    expect(nameOf([idle, old, left])).toBe('idle');
    expect(nameOf([left])).toBe('left');
  });

  it('counts a row without worked issues by its issue link alone, but no lane', () => {
    expect(issueBuildersOf([row('c', { issueId: 'pan-3' })])['PAN-3']).toMatchObject({ kind: 'building', onlyLinked: true });
    expect(issueBuildersOf([row('c', { issueId: 'PAN-3', laneRole: 'builder' })])).toEqual({});
  });

  it('answers the same list once', () => {
    const rows = [row('c', { workedIssues: WORKED })];
    expect(issueBuildersOf(rows)).toBe(issueBuildersOf(rows));
  });
});
