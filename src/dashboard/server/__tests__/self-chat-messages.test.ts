/** PAN-8348 WI-5: `POST /api/self/chat-messages` acts for the conversation of the token, and says that nothing was sent. */
import { describe, expect, it } from 'vitest';

import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { handleSelfChatMessage } from '../routes/self-chat-messages.js';
import type { PrepareResult } from '../services/chat-prepared-messages.js';

const token = (agentId: string, agentKind: 'agent' | 'conversation'): DashboardCredential => ({ kind: 'token', tokenId: 't', scopes: ['tell'], agentId, agentKind, role: agentKind === 'agent' ? 'work' : 'conversation' });
const OTTER = token('otter', 'conversation');
const caller = {
  getAgentState: () => ({ workspace: '/w', issueId: 'PAN-1' }),
  getConversationByName: () => ({ cwd: '/p', tmuxSession: 'conv-otter', issueId: null }),
};
const WAITS: PrepareResult = { ok: true, place: '#launch', service: 'Slack', thread: 'new', replaced: false, kept: [], left: [], folders: null };

async function call(credential: DashboardCredential | null, body: unknown, result: PrepareResult | null = WAITS) {
  const asked: unknown[][] = [];
  const prepare = async (...args: unknown[]) => {
    asked.push(args);
    return result!;
  };
  const response = await handleSelfChatMessage(credential, typeof body === 'string' ? body : JSON.stringify(body), { caller, preparedMessages: () => (result === null ? null : { prepare }) });
  return { ...response, asked };
}

describe('POST /api/self/chat-messages', () => {
  it('says where the message goes, that it waits, and what became of the files', async () => {
    const result: PrepareResult = { ...WAITS, thread: 'reply', replaced: true, kept: [{ name: 'budget.csv', size: 3 }], left: [{ name: '.env', why: 'secret' }], folders: ['/p'] };
    expect(await call(OTTER, { text: 'The budget.', files: ['budget.csv', '.env'], replyTo: 'id-1', place: '#launch' }, result)).toEqual({
      status: 200,
      body: {
        status: 'waits', place: '#launch', service: 'Slack', thread: 'reply', replaced: true,
        kept: [{ name: 'budget.csv', size: 3 }], refused: [{ name: '.env', why: 'it may hold a key, a password or a sign-in' }], folders: ['/p'],
        note: 'Your operator decides whether this message goes out. Do not write that it was sent. You do not hear what they decide.',
      },
      asked: [['otter', { text: 'The budget.', files: ['budget.csv', '.env'], replyTo: 'id-1', place: '#launch' }]],
    });
  });

  it('says that a message that went out at once is posted (PAN-8465)', async () => {
    expect(await call(OTTER, { text: 'Hi' }, { ...WAITS, sent: true })).toMatchObject({ status: 200, body: { status: 'sent', note: 'The message is posted. Do not send it again.' } });
  });

  it('takes the conversation from the token, a text or files alone, and passes a refusal on', async () => {
    const refused = { ok: false, status: 409, code: 'no-connected-place', error: 'Not connected.' } as const;
    expect(await call(OTTER, { text: 'Hi', conversation: 'badger' }, refused)).toEqual({
      status: 409, body: { error: 'Not connected.', code: 'no-connected-place' }, asked: [['otter', { text: 'Hi', files: [], replyTo: null, place: null }]],
    });
    expect((await call(OTTER, { files: ['a.md'], text: null })).asked).toEqual([['otter', { text: null, files: ['a.md'], replyTo: null, place: null }]]);
  });

  it('refuses everybody but a conversation', async () => {
    const body = { text: 'Hi' };
    expect(await call({ kind: 'internal-token' }, body)).toMatchObject({ status: 403, body: { code: 'not-an-agent-token' }, asked: [] });
    expect(await call(null, body)).toMatchObject({ status: 403, asked: [] });
    expect(await call(token('agent-pan-1', 'agent'), body)).toMatchObject({ status: 403, body: { code: 'not-a-conversation' }, asked: [] });
  });

  it('refuses a body with nothing to send, or with a wrong field', async () => {
    for (const body of ['{', 'null', {}, { text: ' \n' }, { files: [] }, { text: 1 }, { text: 'a', files: 'a' }, { files: [''] }, { files: [1] }, { files: ['x'.repeat(4_001)] }, { files: Array(41).fill('a') }, { text: 'a', replyTo: '' }, { text: 'a', replyTo: 7 }, { text: 'a', place: 'x'.repeat(301) }]) {
      expect(await call(OTTER, body), JSON.stringify(body).slice(0, 60)).toMatchObject({ status: 400, body: { code: 'bad-body' }, asked: [] });
    }
  });

  it('refuses a text that is too long, and does not cut it', async () => {
    expect(await call(OTTER, { text: 'x'.repeat(10_001) })).toMatchObject({ status: 400, body: { code: 'too-long' }, asked: [] });
    expect(await call(OTTER, { text: 'x'.repeat(10_000) })).toMatchObject({ status: 200 });
  });

  it('says so when no chat is connected', async () => {
    expect(await call(OTTER, { text: 'Hi' }, null)).toMatchObject({ status: 409, body: { code: 'no-connected-chats' } });
  });
});
