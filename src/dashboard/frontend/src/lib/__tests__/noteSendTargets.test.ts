import type { AgentSnapshot } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import type { Conversation } from '../../components/CommandDeck/ConversationList';
import { buildSendTargets } from '../noteSendTargets';

// PAN-6041 (WI-5, PRD §5.4): the Send-to popover's rows.

const NOW = Date.parse('2026-12-06T12:00:00.000Z');

const conversation = (name: string, overrides: Partial<Conversation> = {}): Conversation => ({
  id: 1,
  name,
  tmuxSession: `conv-${name}`,
  status: 'active',
  cwd: '/repo',
  issueId: 'PAN-1',
  createdAt: '2026-12-06T10:00:00.000Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: true,
  ...overrides,
});

const agent = (id: string, overrides: Partial<AgentSnapshot> = {}): AgentSnapshot => ({
  id,
  issueId: 'PAN-1',
  status: 'running',
  ...overrides,
});

describe('buildSendTargets (PAN-6041)', () => {
  it('lists an issue owner’s live conversations newest first and its work agent before review', () => {
    const targets = buildSendTargets(
      { kind: 'issue', issueId: 'pan-1' },
      [
        conversation('older', { title: 'Older', createdAt: '2026-12-06T09:00:00.000Z' }),
        conversation('newer', { createdAt: '2026-12-06T11:00:00.000Z', isWorking: true }),
        conversation('stopped', { sessionAlive: false, status: 'ended' }),
        conversation('other-issue', { issueId: 'PAN-2' }),
      ],
      [
        agent('agent-pan-1-review', { role: 'review' }),
        agent('agent-pan-1', { role: 'work' }),
        agent('flywheel-orchestrator', { role: 'flywheel' }),
        agent('conv-newer'),
        agent('agent-pan-1-test', { role: 'test', status: 'stopped' }),
      ],
      NOW,
    );
    expect(targets.scopeLabel).toBe('pan-1');
    expect(targets.conversations.map((row) => [row.id, row.label, row.state])).toEqual([
      ['newer', 'newer', 'running'],
      ['older', 'Older', 'idle'],
    ]);
    expect(targets.agents.map((row) => [row.id, row.label])).toEqual([
      ['agent-pan-1', 'PAN-1 · work'],
      ['agent-pan-1-review', 'PAN-1 · review'],
    ]);
    expect(targets.emptyConversationsText).toBeNull();
  });

  it('marks a working conversation live with state "running"', () => {
    const [row] = buildSendTargets({ kind: 'issue', issueId: 'PAN-1' }, [conversation('c', { isWorking: true })], [], NOW).conversations;
    expect(row).toEqual({ kind: 'conversation', id: 'c', label: 'c', state: 'running', live: true });
  });

  it('lists a conversation owner first, then its issue’s siblings and agents', () => {
    const targets = buildSendTargets(
      { kind: 'conversation', name: 'self' },
      [
        conversation('sibling', { createdAt: '2026-12-06T11:30:00.000Z', pendingInputCount: 1 }),
        conversation('self', { title: 'My conversation', createdAt: '2026-12-06T08:00:00.000Z' }),
      ],
      [agent('agent-pan-1', { role: 'work', status: 'starting' })],
      NOW,
    );
    expect(targets.scopeLabel).toBe('My conversation');
    expect(targets.conversations.map((row) => [row.id, row.state])).toEqual([
      ['self', 'idle'],
      ['sibling', 'needs you'],
    ]);
    expect(targets.agents).toEqual([{ kind: 'agent', id: 'agent-pan-1', label: 'PAN-1 · work', state: 'starting', live: false }]);
  });

  it('lists at most 8 conversations and no agents for a floating owner', () => {
    const many = Array.from({ length: 10 }, (_, index) =>
      conversation(`c${index}`, { createdAt: new Date(NOW - (index + 1) * 60_000 * 10).toISOString() }),
    );
    const targets = buildSendTargets({ kind: 'floating' }, many, [agent('agent-pan-1', { role: 'work' })], NOW);
    expect(targets.scopeLabel).toBe('Not tied to a conversation');
    expect(targets.conversations.map((row) => row.id)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
    expect(targets.agents).toEqual([]);
  });

  it('says so when no conversation is running', () => {
    const targets = buildSendTargets({ kind: 'issue', issueId: 'PAN-1' }, [conversation('gone', { sessionAlive: false, status: 'ended' })], [], NOW);
    expect(targets.conversations).toEqual([]);
    expect(targets.emptyConversationsText).toBe('No running conversations for PAN-1.');
  });
});
