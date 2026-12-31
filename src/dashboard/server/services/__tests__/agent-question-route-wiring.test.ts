/** PAN-8361: what the live wiring counts as woken. Only the doors that start a session are replaced. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const doors = vi.hoisted(() => ({ messageAgent: vi.fn(), deliver: vi.fn(), resume: vi.fn(), message: vi.fn(), comment: vi.fn() }));
vi.mock('../../../../lib/agents.js', () => ({ messageAgent: doors.messageAgent, deliverAgentMessage: doors.deliver }));
vi.mock('../../../../lib/overdeck/conversation-runtime.js', async (original) => ({
  ...(await original<typeof import('../../../../lib/overdeck/conversation-runtime.js')>()), handleConversationResume: doors.resume,
}));
vi.mock('../conversation-message-door.js', () => ({ sendConversationMessageAs: doors.message }));
vi.mock('../../../../lib/tracker/issue-comment.js', () => ({ commentOnIssue: doors.comment, issueCommentRefusal: () => null }));

import { jsonResponse } from '../../http-helpers.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { answerRoutes, type EndedAnswer } from '../agent-question-route.js';

const CREDENTIAL: DashboardCredential = { kind: 'root-session' };
const answer = (askerKind: 'agent' | 'conversation', askerId: string): EndedAnswer => ({
  question: { id: 'q-0000000a', askerKind, askerId, issueId: 'PAN-9', title: 'Which?', choices: [], createdAtMs: 0 },
  label: askerId, answer: 'EU', message: 'the answer', answeredAtMs: 5, mayComment: true, credential: CREDENTIAL,
});
const ROUTE = { wakes: true, issueId: 'PAN-9', flywheel: false };

beforeEach(() => {
  vi.resetAllMocks();
  doors.comment.mockResolvedValue({ ok: true });
});

describe('the live way to an ended asker', () => {
  it('counts an agent as woken only when the message was delivered, not when it became mail', async () => {
    doors.messageAgent.mockResolvedValueOnce({ delivered: true });
    expect(await answerRoutes.send(answer('agent', 'agent-pan-9'), ROUTE)).toBeNull();
    expect(doors.comment).not.toHaveBeenCalled();
    doors.messageAgent.mockResolvedValueOnce({ delivered: false, mailQueued: true, reason: 'agent is paused' });
    expect(await answerRoutes.send(answer('agent', 'agent-pan-9'), ROUTE)).toBeNull();
    expect(doors.comment).toHaveBeenCalledTimes(1);
  });

  it('resumes a conversation and sends the answer to the one that took over', async () => {
    doors.resume.mockResolvedValue(jsonResponse({ name: 'chat~2', sessionAlive: true }));
    doors.message.mockResolvedValue(jsonResponse({ ok: true }));
    expect(await answerRoutes.send(answer('conversation', 'chat'), ROUTE)).toBeNull();
    expect(doors.resume).toHaveBeenCalledWith('chat', {}, expect.objectContaining({ resumeCause: 'operator' }));
    expect(doors.message).toHaveBeenCalledWith(CREDENTIAL, 'chat~2', { message: 'the answer' });
    expect(doors.comment).not.toHaveBeenCalled();
  });

  it.each([
    ['cannot be resumed', jsonResponse({ error: 'Conversation not found' }, { status: 404 }), null],
    ['still waits for its start', jsonResponse({ name: 'chat', sessionAlive: false }), null],
    ['does not take the message', jsonResponse({ name: 'chat', sessionAlive: true }), jsonResponse({ error: 'busy' }, { status: 409 })],
  ])('comments instead when the conversation %s', async (_name, resumed, sent) => {
    doors.resume.mockResolvedValue(resumed);
    if (sent) doors.message.mockResolvedValue(sent);
    expect(await answerRoutes.send(answer('conversation', 'chat'), ROUTE)).toBeNull();
    expect(doors.message).toHaveBeenCalledTimes(sent ? 1 : 0);
    expect(doors.comment).toHaveBeenCalledTimes(1);
  });
});
