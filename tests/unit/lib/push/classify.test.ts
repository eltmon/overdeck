import { describe, expect, it, vi } from 'vitest';

import { phoneIssueSheetPath, type ToApproveEntry } from '@overdeck/contracts';
import {
  edgeNotificationFromEvent,
  pendingItemsFromConversationRow,
  pendingItemsFromEnrichment,
  pendingItemFromToApprove,
  toNotification,
} from '../../../../src/lib/push/classify.js';

const NOW = '2026-11-01T00:00:00.000Z';
const QUESTION_TEXT = 'Should I delete the staging database before the migration runs?';

describe('push classifier (PAN-2354)', () => {
  const entry: ToApproveEntry = {
    id: 'm-1', kind: 'message', service: 'google-chat', status: 'waiting', revision: 2, writerId: '2', writerName: 'Mia', placeLabel: 'Team', text: 'please answer', quoted: null, thread: null, files: 0, repeats: 1,
    arrivedAt: NOW, answerFirst: false, answers: null, lastError: null,
    target: { issueId: null, conversation: 'otter', projectKey: null, projects: [], issueTitle: null, issueUrl: null, conversationTitle: null, projectName: null, ended: false, model: null, plan: null },
  };
  const approve = (more: Partial<ToApproveEntry>) => toNotification(pendingItemFromToApprove({ ...entry, ...more }), { includePreview: true, now: NOW }).approve;

  it('offers Approve for a waiting message only when it has no quote, also not a missing one (PAN-8023)', () => {
    expect(approve({})).toEqual({ id: 'm-1', revision: 2 });
    expect(approve({ quoted: 'When?', quotedWriter: 'Mia' })).toBe('read');
    expect(approve({ quotedWriter: null, quoteMissing: true })).toBe('read');
  });

  it('never offers Approve for an answer that may be about something else, however short (PAN-8023)', () => {
    expect(approve({ kind: 'answer', text: 'Yes.' })).toEqual({ id: 'm-1', revision: 2 });
    expect(approve({ kind: 'answer', text: 'Yes.', mixed: true })).toBe('read');
  });

  it('a prepared message can only be read from the notification (PAN-8348)', () => {
    const prepared = { ...entry, kind: 'answer', text: 'The budget is ready.', prepared: { to: null } } as const;
    const shown = (includePreview: boolean) => toNotification(pendingItemFromToApprove(prepared), { includePreview, now: NOW });
    expect(shown(true)).toMatchObject({ title: 'Approval · a message to a chat', body: 'To Team, Google Chat: The budget is ready.', approve: 'read' });
    expect(shown(false)).toMatchObject({ publicTitle: 'Approval · a message to a chat', body: 'A conversation wants to send a message. It waits for you.', approve: 'read' });
  });

  describe('a message that goes on by itself (PAN-8246)', () => {
    const START = '2026-11-01T09:00:00.000Z';
    const END = '2026-11-01T09:00:30.000Z';
    const counting = { rule: { id: 'p-1', seconds: 30 }, countdown: { endsAt: END, seconds: 30 }, stopped: null } as const;
    const failed = { ...counting, countdown: null, stopped: 'failed' } as const;
    const shown = (more: Partial<ToApproveEntry>, includePreview: boolean) => toNotification(pendingItemFromToApprove({ ...entry, ...more }), { includePreview, now: NOW });

    it('names the time in every text, and can be stopped', () => {
      expect(shown({ automatic: counting }, false)).toMatchObject({
        tag: 'msg:m-1', title: 'Approval · a message', publicTitle: 'Approval · a message goes on in 30 seconds', body: 'A message goes on in 30 seconds unless you stop it.', approve: 'read', wait: { id: 'm-1', revision: 2 },
      });
      expect(shown({ automatic: counting }, true)).toMatchObject({ body: 'Goes on in 30 seconds: Mia, Google Chat, Team: please answer', approve: { id: 'm-1', revision: 2 }, wait: { id: 'm-1', revision: 2 } });
      expect(shown({ automatic: counting, files: 1 }, true)).toMatchObject({ approve: 'read', wait: { id: 'm-1', revision: 2 } });
      expect(shown({ automatic: { ...counting, countdown: { endsAt: END, seconds: 120 } } }, false).body).toBe('A message goes on in 2 minutes unless you stop it.');
    });

    it('was asked when its countdown started, and every countdown is news', () => {
      expect(pendingItemFromToApprove({ ...entry, automatic: counting })).toMatchObject({ askedAt: START, wave: END });
      expect(pendingItemFromToApprove({ ...entry, automatic: { ...counting, countdown: null, stopped: 'owner' } })).not.toHaveProperty('wave');
      expect(pendingItemFromToApprove(entry)).not.toHaveProperty('wave');
    });

    it('says that it did not go on, and has to be read then', () => {
      expect(pendingItemFromToApprove({ ...entry, automatic: failed })).toMatchObject({ askedAt: NOW, wave: 'failed' });
      expect(shown({ automatic: failed }, false).body).toBe('A message did not go on. It waits for your approval.');
      const preview = shown({ automatic: failed }, true);
      expect(preview).toMatchObject({ publicTitle: 'Approval · a message did not go on', body: 'Did not go on: Mia, Google Chat, Team: please answer', approve: 'read' });
      expect(preview).not.toHaveProperty('wait');
    });
  });

  describe('a message of Overdeck that goes out by itself (PAN-8410)', () => {
    const counting = { rule: { id: 'o-1', seconds: 30 }, countdown: { endsAt: '2026-11-01T09:00:30.000Z', seconds: 30 }, stopped: null } as const;
    const failed = { ...counting, countdown: null, stopped: 'failed' } as const;
    const outgoing = { person: { id: 'U2', name: 'Mia' }, waits: null };
    const answer: Partial<ToApproveEntry> = { kind: 'answer', service: 'slack', placeLabel: '#web', files: 1, outgoing };
    // The writer of a prepared message is the owner.
    const prepared: Partial<ToApproveEntry> = { ...answer, files: 0, writerId: 'U1', writerName: 'Ed', prepared: { to: { writer: 'Mia', at: NOW } } };
    const shown = (more: Partial<ToApproveEntry>, includePreview: boolean) => toNotification(pendingItemFromToApprove({ ...entry, ...more }), { includePreview, now: NOW });

    it.each([
      ['an answer', answer, 'Approval · an answer goes out in 30 seconds', 'An answer goes out in 30 seconds unless you stop it.'],
      ['a prepared message', prepared, 'Approval · a message to a chat goes out in 30 seconds', 'A message goes out to a chat in 30 seconds unless you stop it.'],
    ])('names the time of %s, can be stopped, and is approved only after reading', (_what, more, publicTitle, body) => {
      const wait = { id: 'm-1', revision: 2 };
      expect(shown({ ...more, automatic: counting }, false)).toMatchObject({ publicTitle, body, approve: 'read', wait });
      expect(shown({ ...more, automatic: counting }, true)).toMatchObject({ body: 'Goes out in 30 seconds to Mia, Slack, #web: please answer', approve: 'read', wait });
    });

    it.each([
      ['an answer', answer, 'Approval · an answer did not go out', 'An answer did not go out. It waits for your approval.'],
      ['a prepared message', prepared, 'Approval · a message to a chat did not go out', 'A message to a chat did not go out. It waits for your approval.'],
    ])('says that %s did not go out', (_what, more, publicTitle, body) => {
      const shownNow = shown({ ...more, automatic: failed }, false);
      expect(shownNow).toMatchObject({ publicTitle, body, approve: 'read' });
      expect(shownNow).not.toHaveProperty('wait');
      expect(shown({ ...more, automatic: failed }, true).body).toBe('Did not go out to Mia, Slack, #web: please answer');
      expect(pendingItemFromToApprove({ ...entry, ...more, automatic: failed }).wave).toBe('failed');
    });

    it('speaks as before while nothing counts', () => {
      expect(shown(answer, false).body).toBe('An answer waits for your approval.');
      expect(shown(prepared, true).body).toBe('To #web, Slack: please answer');
    });
  });

  it('turns an agent AUQ into a question keyed auq:<id> with a subject url', () => {
    const { subject, items } = pendingItemsFromEnrichment({
      agentId: 'agent-pan-1',
      issueId: 'PAN-1',
      role: 'work',
      pendingAskUserQuestion: { toolUseId: 'toolu_01', askedAt: NOW, questions: [{ question: QUESTION_TEXT }] },
    });
    expect(subject).toBe('agent:agent-pan-1');
    expect(items).toEqual([expect.objectContaining({ key: 'auq:toolu_01', kind: 'question', category: 'question', url: '/m?subject=agent-pan-1', label: 'PAN-1 work' })]);
  });

  it('treats a pan ask operator decision as a question', () => {
    const { items } = pendingItemsFromEnrichment({
      agentId: 'agent-pan-2',
      pendingAskUserQuestion: { toolUseId: 'operator-decision:abc', askedAt: NOW, questions: [{ question: 'Pick one' }] },
    });
    expect(items).toEqual([expect.objectContaining({ key: 'auq:operator-decision:abc', kind: 'question' })]);
  });

  it('maps an agent permission request to perm:pending', () => {
    const { items } = pendingItemsFromEnrichment({ agentId: 'agent-pan-3', pendingInputKinds: ['permissionRequest'] });
    expect(items).toEqual([expect.objectContaining({ key: 'perm:pending', kind: 'approval', category: 'permission' })]);
  });

  it('maps an agent plan to plan:<id>', () => {
    const { items } = pendingItemsFromEnrichment({
      agentId: 'agent-pan-4',
      pendingProposedPlan: { toolUseId: 'toolu_p', askedAt: NOW, plan: '\n# Plan\nstep' },
    });
    expect(items).toEqual([expect.objectContaining({ key: 'plan:toolu_p', kind: 'approval', category: 'plan', preview: '# Plan' })]);
  });

  it('gives an AUQ, a plan and a permission the categories question, plan, permission', () => {
    const { items } = pendingItemsFromEnrichment({
      agentId: 'agent-pan-cat',
      pendingAskUserQuestion: { toolUseId: 'toolu_cat', askedAt: NOW, questions: [{ question: QUESTION_TEXT }] },
      pendingProposedPlan: { toolUseId: 'toolu_cat_p', askedAt: NOW, plan: 'step' },
      pendingInputKinds: ['permissionRequest'],
    });
    expect(items.map(item => item.category)).toEqual(['question', 'plan', 'permission']);
  });

  it('keys a conversation permission by signature and encodes the subject', () => {
    const { subject, items } = pendingItemsFromConversationRow({ name: 'my conv', pendingPermission: { signature: 'sig', since: NOW } });
    expect(subject).toBe('conv:my conv');
    expect(items).toEqual([expect.objectContaining({ key: 'perm:sig', url: '/m?subject=my%20conv', askedAt: NOW })]);
    expect(pendingItemsFromConversationRow({ name: 'a.b', pendingPermission: { signature: null } }).items)
      .toEqual([expect.objectContaining({ key: 'perm:pending', url: '/m?subject=a.b' })]);
  });

  it('gives no items for a pane choice alone', () => {
    const row = { name: 'c', pendingPaneChoice: { kind: 'session-resume' } } as Parameters<typeof pendingItemsFromConversationRow>[0];
    expect(pendingItemsFromConversationRow(row).items).toEqual([]);
  });

  it.each([
    ['verification.started', 'finished', 'Work is done; verification started.'],
    ['merge.completed', 'finished', 'Merged.'],
    ['merge.failed', 'failed', 'Merge failed.'],
    ['review.stall-escalated', 'failed', 'A review stalled and needs you.'],
    ['conflict.repair-escalated', 'failed', 'A conflict repair needs you.'],
    ['verification.deferral-escalated', 'failed', 'Checks could not run (the stack is down) and need you.'],
  ])('maps pipeline.journal %s to %s with a link to the issue sheet', (type, kind, body) => {
    const n = edgeNotificationFromEvent({
      type: 'pipeline.journal',
      timestamp: NOW,
      payload: { issueId: 'PAN-9', entry: { type, issueId: 'PAN-9', at: NOW } },
    });
    expect(n).toEqual(expect.objectContaining({
      kind,
      category: kind,
      body,
      url: phoneIssueSheetPath('PAN-9', { kind: type as never, at: NOW }),
      tag: `journal:PAN-9:${type}:${NOW}`,
      title: expect.stringContaining('PAN-9'),
    }));
  });

  it('uses the journal entry at when present, and the event timestamp when the entry only carries a head sha', () => {
    const withAt = edgeNotificationFromEvent({
      type: 'pipeline.journal',
      timestamp: NOW,
      payload: { issueId: 'PAN-9', entry: { type: 'merge.completed', at: '2026-11-13T19:43:00.000Z' } },
    });
    expect(withAt?.url).toBe(phoneIssueSheetPath('PAN-9', { kind: 'merge.completed', at: '2026-11-13T19:43:00.000Z' }));

    const withHeadOnly = edgeNotificationFromEvent({
      type: 'pipeline.journal',
      timestamp: NOW,
      payload: { issueId: 'PAN-9', entry: { type: 'merge.completed', data: { head: 'abc1234' } } },
    });
    expect(withHeadOnly?.url).toBe(phoneIssueSheetPath('PAN-9', { kind: 'merge.completed', at: NOW }));
  });

  it('ignores verification.failed and other journal types', () => {
    for (const type of ['verification.failed', 'review.verdict', 'merge.attempted']) {
      expect(edgeNotificationFromEvent({ type: 'pipeline.journal', timestamp: NOW, payload: { issueId: 'PAN-9', entry: { type, at: NOW } } })).toBeNull();
    }
  });

  it('maps agent.heartbeat_dead to failed, linking to the issue sheet, and ignores agent.stopped', () => {
    expect(edgeNotificationFromEvent({ type: 'agent.heartbeat_dead', timestamp: NOW, payload: { agentId: 'agent-pan-5', issueId: 'PAN-5' } }))
      .toEqual(expect.objectContaining({
        kind: 'failed',
        category: 'stopped',
        tag: `dead:agent-pan-5:${NOW}`,
        body: 'The agent stopped responding.',
        url: phoneIssueSheetPath('PAN-5', { kind: 'stopped', at: NOW }),
      }));
    expect(edgeNotificationFromEvent({ type: 'agent.stopped', timestamp: NOW, payload: { agentId: 'agent-pan-5' } })).toBeNull();
  });

  it('keeps url /m for agent.heartbeat_dead without an issueId', () => {
    expect(edgeNotificationFromEvent({ type: 'agent.heartbeat_dead', timestamp: NOW, payload: { agentId: 'agent-pan-5' } }))
      .toEqual(expect.objectContaining({ url: '/m' }));
  });

  // PAN-5074: an agent whose stop was already recorded ended normally.
  it('returns null for agent.heartbeat_dead when the stop was already recorded', () => {
    const event = { type: 'agent.heartbeat_dead', timestamp: NOW, payload: { agentId: 'planning-pan-5', issueId: 'PAN-5' } };
    const stopAlreadyRecorded = vi.fn((agentId: string) => agentId === 'planning-pan-5');
    expect(edgeNotificationFromEvent(event, { stopAlreadyRecorded })).toBeNull();
    expect(stopAlreadyRecorded).toHaveBeenCalledWith('planning-pan-5');
    expect(edgeNotificationFromEvent(event, { stopAlreadyRecorded: () => false }))
      .toEqual(expect.objectContaining({ kind: 'failed', body: 'The agent stopped responding.' }));
  });

  it('never puts the conversation title in the public title', () => {
    const { items } = pendingItemsFromConversationRow({
      name: 'conv-1',
      title: 'Secret merger talks',
      pendingAskUserQuestion: { toolUseId: 'toolu_q', askedAt: NOW, questions: [{ question: QUESTION_TEXT }] },
    });
    const n = toNotification(items[0]!, { includePreview: false, now: NOW });
    expect(n.title).toBe('Question · Secret merger talks');
    expect(n.publicTitle).toBe('Question · a conversation');
    expect(n.publicTitle).not.toContain('Secret');
  });

  it('keeps question text out of the default body', () => {
    const { items } = pendingItemsFromEnrichment({
      agentId: 'agent-pan-6',
      issueId: 'PAN-6',
      pendingAskUserQuestion: { toolUseId: 'toolu_x', askedAt: NOW, questions: [{ question: QUESTION_TEXT }] },
    });
    const n = toNotification(items[0]!, { includePreview: false, now: NOW });
    expect(n.body).toBe('Tap to answer.');
    expect(JSON.stringify(n)).not.toContain('staging database');
    expect(n.publicTitle).toBe('Question · PAN-6');
  });

  it('caps the preview body at 140 characters when includePreview is on', () => {
    const { items } = pendingItemsFromEnrichment({
      agentId: 'agent-pan-7',
      pendingAskUserQuestion: { toolUseId: 'toolu_y', askedAt: NOW, questions: [{ question: 'x'.repeat(300) }] },
    });
    const n = toNotification(items[0]!, { includePreview: true, now: NOW });
    expect(n.body.length).toBeLessThanOrEqual(140);
    expect(n.body.endsWith('…')).toBe(true);
  });

  describe('issue titles in the private title only (PAN-6118)', () => {
    it('stamps the title onto a pipeline.journal merge.failed title, leaving the public title and tag bare', () => {
      const withTitle = edgeNotificationFromEvent(
        { type: 'pipeline.journal', timestamp: NOW, payload: { issueId: 'PAN-6038', entry: { type: 'merge.failed', at: NOW } } },
        { issueTitle: () => 'Browser stream protocol' },
      );
      expect(withTitle?.title).toBe('Failed · PAN-6038 (Browser stream protocol)');
      expect(withTitle?.publicTitle).toBe('Failed · PAN-6038');

      const withoutTitle = edgeNotificationFromEvent(
        { type: 'pipeline.journal', timestamp: NOW, payload: { issueId: 'PAN-6038', entry: { type: 'merge.failed', at: NOW } } },
      );
      expect(withTitle?.tag).toBe(withoutTitle?.tag);
    });

    it('stamps the title onto an agent.heartbeat_dead title, leaving the public title bare', () => {
      const withTitle = edgeNotificationFromEvent(
        { type: 'agent.heartbeat_dead', timestamp: NOW, payload: { agentId: 'agent-pan-6038', issueId: 'PAN-6038' } },
        { issueTitle: () => 'Browser stream protocol' },
      );
      expect(withTitle?.title).toBe('Failed · PAN-6038 (Browser stream protocol)');
      expect(withTitle?.publicTitle).toBe('Failed · PAN-6038');
    });

    it('produces a Question title with the issue title and role; without issueTitle every existing case still holds', () => {
      const { items } = pendingItemsFromEnrichment(
        {
          agentId: 'agent-pan-6038',
          issueId: 'PAN-6038',
          role: 'work',
          pendingAskUserQuestion: { toolUseId: 'toolu_01', askedAt: NOW, questions: [{ question: QUESTION_TEXT }] },
        },
        { issueTitle: () => 'Browser stream protocol' },
      );
      const n = toNotification(items[0]!, { includePreview: false, now: NOW });
      expect(n.title).toBe('Question · PAN-6038 (Browser stream protocol) work');
      expect(n.publicTitle).toBe('Question · PAN-6038');
    });

    it('never calls issueTitle for an enrichment payload with no pending AUQ, plan or permission', () => {
      const issueTitle = vi.fn(() => 'Browser stream protocol');
      const { items } = pendingItemsFromEnrichment({ agentId: 'agent-pan-6038', issueId: 'PAN-6038' }, { issueTitle });
      expect(items).toEqual([]);
      expect(issueTitle).not.toHaveBeenCalled();
    });

    it('falls back to the bare id when issueTitle throws', () => {
      const n = edgeNotificationFromEvent(
        { type: 'pipeline.journal', timestamp: NOW, payload: { issueId: 'PAN-6038', entry: { type: 'merge.failed', at: NOW } } },
        { issueTitle: () => { throw new Error('boom'); } },
      );
      expect(n?.title).toBe('Failed · PAN-6038');
    });
  });
});
