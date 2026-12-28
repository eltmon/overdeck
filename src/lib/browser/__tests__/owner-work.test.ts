import type { BrowserTabOwner } from '@overdeck/contracts';
import { describe, expect, it, vi } from 'vitest';

import type { IssueStates } from '../../cloister/issue-state-index.js';
import { createOwnerWork, ownerKey, UNKNOWN_ISSUE_ASK_MS, type OwnerWorkDeps } from '../owner-work.js';

// PAN-7711 D-1: whether the work of a tab's owner is finished.

const conversation = (name: string): BrowserTabOwner => ({ kind: 'conversation', name });
const issue = (issueId: string): BrowserTabOwner => ({ kind: 'issue', issueId });

function setup(overrides: Partial<OwnerWorkDeps> = {}) {
  let now = 1_000;
  const held = new Map<string, 'open' | 'closed'>([['PAN-1', 'closed'], ['PAN-2', 'open']]);
  const issueStates = vi.fn(async (ids: readonly string[], _options: { heldOnly?: boolean }): Promise<IssueStates | null> =>
    new Map(ids.map((id) => [id, held.get(id) ?? 'unknown'])));
  const conversations: Record<string, { title: string | null; archivedAt: string | null }> = {
    archived: { title: 'Archived work', archivedAt: '2026-12-01T00:00:00.000Z' },
    ended: { title: 'Ended work', archivedAt: null },
  };
  const deps: OwnerWorkDeps = {
    conversation: async (name) => conversations[name] ?? null,
    linkedTitle: async () => 'Linked work',
    issueStates,
    heldIssue: async (id) => (held.has(id) ? { title: `Title ${id}`, closedAt: held.get(id) === 'closed' ? '2026-12-02T00:00:00.000Z' : null } : null),
    now: () => now,
    ...overrides,
  };
  const resolve = createOwnerWork(deps);
  const workOf = async (owner: BrowserTabOwner) => (await resolve([owner])).get(ownerKey(owner));
  /** The questions that may cause a tracker read. */
  const asked = () => issueStates.mock.calls.filter(([, options]) => !options.heldOnly).map(([ids]) => ids);
  return { resolve, workOf, asked, held, conversations, advance: (ms: number) => void (now += ms) };
}

describe('createOwnerWork (PAN-7711 D-1)', () => {
  it('calls an archived conversation finished, with its archive time and title', async () => {
    expect(await setup().workOf(conversation('archived'))).toEqual({
      work: 'finished', finishedAt: Date.parse('2026-12-01T00:00:00.000Z'), title: 'Archived work',
    });
  });

  it('calls an ended conversation that nobody archived open', async () => {
    expect(await setup().workOf(conversation('ended'))).toEqual({ work: 'open', finishedAt: null, title: 'Ended work' });
  });

  it('follows an unarchive at the next call', async () => {
    const { workOf, conversations } = setup();
    expect((await workOf(conversation('archived')))?.work).toBe('finished');
    conversations['archived'] = { title: 'Archived work', archivedAt: null };
    expect((await workOf(conversation('archived')))?.work).toBe('open');
  });

  it('does not know a conversation without a row or a linked conversation', async () => {
    const { workOf } = setup();
    expect((await workOf(conversation('gone')))?.work).toBe('unknown');
    expect(await workOf(conversation('@env-1/archived'))).toEqual({ work: 'unknown', finishedAt: null, title: 'Linked work' });
  });

  it('reads the state, close time and title of issues, in any letter case', async () => {
    const { workOf } = setup();
    expect(await workOf(issue('pan-1'))).toEqual({ work: 'finished', finishedAt: Date.parse('2026-12-02T00:00:00.000Z'), title: 'Title PAN-1' });
    expect(await workOf(issue('PAN-2'))).toEqual({ work: 'open', finishedAt: null, title: 'Title PAN-2' });
  });

  it('calls a floating pane open', async () => {
    expect((await setup().workOf({ kind: 'floating', group: 'g' }))?.work).toBe('open');
  });

  it('asks for a background read of an unknown issue once per hour, and only for that one (NFR-2)', async () => {
    const { resolve, asked, advance } = setup();
    const owners = [issue('PAN-1'), issue('PAN-2'), issue('PAN-3'), issue('PAN-3')];
    expect((await resolve(owners)).get('issue:PAN-3')?.work).toBe('unknown');
    advance(UNKNOWN_ISSUE_ASK_MS - 1);
    await resolve(owners);
    expect(asked()).toEqual([['PAN-3']]);
    advance(1);
    await resolve(owners);
    expect(asked()).toEqual([['PAN-3'], ['PAN-3']]);
  });

  it('answers unknown for a failed read and still answers for the other owners', async () => {
    const { resolve } = setup({
      issueStates: async () => { throw new Error('no answer'); },
      linkedTitle: async () => { throw new Error('locked'); },
    });
    const works = await resolve([issue('PAN-1'), conversation('@env-1/x'), conversation('archived')]);
    expect([...works.values()].map((entry) => entry.work)).toEqual(['unknown', 'unknown', 'finished']);
    const { workOf } = setup({ issueStates: async () => null });
    expect((await workOf(issue('PAN-1')))?.work).toBe('unknown');
  });
});
