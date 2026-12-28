/** PAN-7712: a delivered schedule wakes the thread in the real store. The delivery itself is a stand-in. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const message = vi.hoisted(() => vi.fn(async () => ({ status: 200, body: {} })));
vi.mock('../../../../lib/overdeck/conversation-message.js', () => ({ handleConversationMessage: message }));
vi.mock('../../../../lib/overdeck/conversation-liveness.js', () => ({ conversationHarnessAlive: async () => true }));

import { createConversationSchedule } from '../../../../lib/overdeck/conversation-schedules.js';
import { getConversationTriage, settleConversation } from '../../../../lib/overdeck/conversation-triage-store.js';
import { createConversation } from '../../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { runScheduleSweepOnce } from '../conversation-schedule-service.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7712-schedule-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('a run on a successor wakes the settled root of its thread', async () => {
  for (const [name, parentName] of [['lead', undefined], ['successor', 'lead']] as const) {
    createConversation({ name, tmuxSession: `conv-${name}`, cwd: home, harness: 'claude-code', ...(parentName ? { parentName } : {}) });
  }
  settleConversation('lead', 'merge');
  const created = createConversationSchedule('successor', { prompt: 'Check the build', cron: '0 21 * * *', timeZone: 'UTC', enabled: true });
  expect(created.status).toBe('created');
  getOverdeckDatabase().prepare('UPDATE conversation_schedules SET next_run_at = ?').run(Date.now() - 1_000);

  expect(await runScheduleSweepOnce()).toEqual({ fired: 1, failed: 0, skipped: 0 });
  expect(getConversationTriage('lead')?.settledAt).toBeNull();
});
