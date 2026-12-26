/** PAN-7201: an answer to a conversation goes through the message door every client uses (PAN-7164), as the person who gave it. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../conversation-message-door.js', () => ({ sendConversationMessageAs: send }));
vi.mock('../../../../lib/overdeck/conversations.js', async (original) => ({
  ...(await original<typeof import('../../../../lib/overdeck/conversations.js')>()),
  getConversationByName: (name: string) => (name === 'conv-flywheel' ? { name, title: 'Flywheel', cwd: '/w', tmuxSession: name, issueId: null, status: 'active', harness: 'codex', claudeSessionId: null } : null),
}));

import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { jsonResponse } from '../../http-helpers.js';
import { agentQuestions } from '../agent-questions.js';

const oldHome = process.env.OVERDECK_HOME;
const home = mkdtempSync(join(tmpdir(), 'pan-7201-delivery-'));
process.env.OVERDECK_HOME = home;

afterAll(() => {
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

it('sends the answer with the credential of the person who clicked, and keeps the question when the door refuses', async () => {
  const phone = { kind: 'phone', tokenId: 't', clientId: 'c', phoneKey: 'k', scopes: ['approve' as const] } as const;
  const asked = await agentQuestions.ask({ kind: 'internal-token' }, {
    from: 'conv-flywheel', title: 'Ship?', context: 'Green.', choices: [{ label: 'Yes', effect: 'It ships.' }, { label: 'No', effect: 'It waits.' }],
  });
  const id = String(asked.body.id);
  send.mockResolvedValueOnce(jsonResponse({ error: 'Waiting: the agent needs a permission answer first' }, { status: 409 }));
  expect((await agentQuestions.answer({ ...phone, scopes: [...phone.scopes] }, id, { answer: 'Yes' })).body.reason).toBe('Not sent: Waiting: the agent needs a permission answer first');
  send.mockResolvedValueOnce(jsonResponse({ ok: true }));
  expect((await agentQuestions.answer({ ...phone, scopes: [...phone.scopes] }, id, { answer: 'Yes' })).body.status).toBe('received');
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'phone' }), 'conv-flywheel', { message: `Operator answered your question (${id}):\n\nQ: Ship?\nA: Yes\n(It ships.)` });
});
