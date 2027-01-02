/** PAN-8250 WI-2: `POST /api/self/chat-answer-files` acts for the conversation of the token, and says what became of each file. */
import { describe, expect, it } from 'vitest';

import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { handleChatAnswerFiles } from '../routes/self-chat-files.js';
import type { AttachResult } from '../services/chat-answer-files.js';

const token = (agentId: string, agentKind: 'agent' | 'conversation'): DashboardCredential => ({ kind: 'token', tokenId: 't', scopes: ['tell'], agentId, agentKind, role: agentKind === 'agent' ? 'work' : 'conversation' });
const OTTER = token('otter', 'conversation');
const caller = {
  getAgentState: () => ({ workspace: '/w', issueId: 'PAN-1' }),
  getConversationByName: () => ({ cwd: '/p', tmuxSession: 'conv-otter', issueId: null }),
};

function call(credential: DashboardCredential | null, body: unknown, result?: AttachResult | null) {
  const asked: unknown[][] = [];
  const attach = async (...args: unknown[]) => {
    asked.push(args);
    return result!;
  };
  const answer = handleChatAnswerFiles(credential, typeof body === 'string' ? body : JSON.stringify(body), { caller, answerFiles: () => (result === null ? null : { attach }) });
  return answer.then((response) => ({ ...response, asked }));
}

describe('POST /api/self/chat-answer-files', () => {
  it('says which files were kept, why the others were not, and that nothing was sent', async () => {
    const set = { kept: [{ n: 1, name: 'fix.patch', type: 'application/octet-stream', size: 12 }], left: [{ name: '.env', why: 'secret' as const }] };
    expect(await call(OTTER, { message: 'id-1', files: ['fix.patch', '.env'] }, { ok: true, set, folders: ['/p'] })).toEqual({
      status: 200,
      body: {
        kept: [{ name: 'fix.patch', size: 12 }],
        refused: [{ name: '.env', why: 'it may hold a key, a password or a sign-in' }],
        folders: ['/p'],
        note: 'These files go out with your answer, unless your operator chose to look first. Do not write that they arrived.',
      },
      asked: [['otter', 'id-1', ['fix.patch', '.env']]],
    });
  });

  it('takes the conversation from the token, and passes a refusal on', async () => {
    const refused = { ok: false, status: 409, code: 'answer-made', error: 'Too late.' } as const;
    expect(await call(OTTER, { message: 'id-1', files: [], conversation: 'badger' }, refused)).toEqual({ status: 409, body: { error: 'Too late.', code: 'answer-made' }, asked: [['otter', 'id-1', []]] });
  });

  it('refuses everybody but a conversation', async () => {
    const body = { message: 'id-1', files: [] };
    expect(await call({ kind: 'internal-token' }, body)).toMatchObject({ status: 403, body: { code: 'not-an-agent-token' }, asked: [] });
    expect(await call(null, body)).toMatchObject({ status: 403, asked: [] });
    expect(await call(token('agent-pan-1', 'agent'), body)).toMatchObject({ status: 403, body: { code: 'not-a-conversation' }, asked: [] });
  });

  it('refuses a body that is not a message with a list of paths', async () => {
    for (const body of ['{', 'null', {}, { message: '', files: [] }, { message: 'id-1' }, { message: 'id-1', files: 'a' }, { message: 'id-1', files: [''] }, { message: 'id-1', files: [1] }, { message: 'id-1', files: ['x'.repeat(4_001)] }, { message: 'id-1', files: Array(41).fill('a') }]) {
      expect(await call(OTTER, body), JSON.stringify(body).slice(0, 60)).toMatchObject({ status: 400, body: { code: 'bad-body' }, asked: [] });
    }
  });

  it('says so when no chat is connected', async () => {
    expect(await call(OTTER, { message: 'id-1', files: [] }, null)).toMatchObject({ status: 409, body: { code: 'no-connected-chats' } });
  });
});
