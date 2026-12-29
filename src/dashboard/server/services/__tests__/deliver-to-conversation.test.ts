/**
 * PAN-7651 (review of #8040) — `deliverToConversation` through the real message
 * door: only a refusal before the first typed byte may be repeated. PAN-8045:
 * the same for a held message.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const door = vi.hoisted(() => ({
  deliverAgentMessage: vi.fn(),
  permission: vi.fn(),
  account: vi.fn(),
}));
vi.mock('../../../../lib/agents.js', async (original) => ({ ...(await original<object>()), deliverAgentMessage: door.deliverAgentMessage }));
vi.mock('../../../../lib/agents/input-target.js', async (original) => ({
  ...(await original<object>()), ensureMainInputTarget: async () => ({ ok: true, inputTarget: 'main' }),
}));
vi.mock('../../../../lib/overdeck/conversation-permission.js', async (original) => ({ ...(await original<object>()), conversationPendingPermission: door.permission }));
vi.mock('../../../../lib/claude-account-use.js', async (original) => ({ ...(await original<object>()), ensureOnCurrentClaudeAccount: door.account }));

import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { createConversation } from '../../../../lib/overdeck/conversations.js';
import { headScheduledMessage, scheduleConversationMessage } from '../../../../lib/overdeck/conversation-scheduled-messages.js';
import { tickScheduledMessages } from '../../../../lib/overdeck/scheduled-message-delivery.js';
import { deliverToConversation } from '../usage-limit-hold.js';

let testHome: string;

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'pan-deliver-to-conversation-'));
  vi.stubEnv('OVERDECK_HOME', testHome);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  door.deliverAgentMessage.mockReset();
  door.permission.mockResolvedValue(null);
  door.account.mockResolvedValue({ outcome: 'unchanged' });
  createConversation({ name: 'lane', tmuxSession: 'conv-lane', cwd: testHome, harness: 'claude-code', status: 'active', titleSource: 'manual', title: 'Lane' });
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(testHome, { recursive: true, force: true });
});

it.each([
  ['the text is in the composer, unsent', 'refused: message_unsubmitted — press Enter', false],
  ['a dialog came up after the paste', 'refused: agent_blocked_after_paste — answer it', false],
  ['Herdr did not answer', 'herdr call timed out', false],
  ['no reason at all', undefined, false],
  ['refused before the paste', 'refused: agent_blocked — the agent is waiting at a dialog', true],
])('%s: %s', async (_name, failure, knownNotDelivered) => {
  door.deliverAgentMessage.mockResolvedValue({ ok: false, path: 'herdr', failure });
  expect(await deliverToConversation('lane', 'Go on')).toMatchObject({ ok: false, knownNotDelivered });
});

it('may repeat what the door held back before it typed', async () => {
  door.permission.mockResolvedValue({ answerable: true, agentLabel: 'main' });
  expect(await deliverToConversation('lane', 'Go on')).toMatchObject({ ok: false, knownNotDelivered: true });
  door.permission.mockResolvedValue(null);
  door.account.mockResolvedValue({ outcome: 'failed', error: 'no session' });
  expect(await deliverToConversation('lane', 'Go on')).toMatchObject({ ok: false, knownNotDelivered: true });
  expect(door.deliverAgentMessage).not.toHaveBeenCalled();
});

it.each([
  ['refused: message_unsubmitted — press Enter', 1, 'unknown'],
  ['refused: agent_blocked — the agent is waiting at a dialog', 2, 'pending'],
])('a held message after "%s": %i deliveries in two ticks', async (failure, deliveries, status) => {
  door.deliverAgentMessage.mockResolvedValue({ ok: false, path: 'herdr', failure });
  const due = Date.now();
  await scheduleConversationMessage('lane', 'Go on', { now: () => due, readUsageLimit: async () => null });
  for (const now of [due, due + 60_000]) {
    await tickScheduledMessages({ now: () => now, readUsageLimit: async () => null, harnessAlive: async () => true, paneBlocked: async () => false, emit: () => {}, log: () => {} });
  }
  expect(door.deliverAgentMessage).toHaveBeenCalledTimes(deliveries);
  expect(headScheduledMessage('lane')).toMatchObject({ status });
});
