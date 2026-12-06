/**
 * PAN-5681: the real usage-limit capture through the real feed and
 * conversation read on a Herdr pane. The permission check runs first on the
 * same screen, so this proves it does not claim the menu and the pane-choice
 * check reports it as `usageLimit`.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-5681-usage-limit-feed-'));
process.env.OVERDECK_HOME = TEST_HOME;

const FIXTURE = readFileSync(
  new URL('../../__fixtures__/claude-code-usage-limit/weekly-limit-menu.txt', import.meta.url),
  'utf8',
);

const resolveAgentPaneIo = vi.hoisted(() => vi.fn());
vi.mock('../../terminal-backends/agent-pane-io.js', () => ({ resolveAgentPaneIo }));
vi.mock('../../../dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })),
}));
vi.mock('../conversation-input-target.js', () => ({ readConversationInputTarget: vi.fn(async () => undefined) }));

const { parsePermissionPrompt } = await import('../../agents/permission-prompt.js');
const { createConversation } = await import('../conversations.js');
const { closeOverdeckDatabase } = await import('../infra.js');
const { getConversationRead, getConversationsPendingInputFeed } = await import('../conversation-reads.js');

resolveAgentPaneIo.mockResolvedValue({ backend: 'herdr', read: async () => FIXTURE, sendKey: vi.fn() });
createConversation({ name: 'limit-feed', tmuxSession: 'conv-limit-feed', cwd: TEST_HOME, title: 'Flywheel' });

afterAll(() => {
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('usage-limit menu through the conversation reads', () => {
  it('is not a permission prompt', () => {
    expect(parsePermissionPrompt(FIXTURE)).toBeNull();
  });

  it('feed row carries the usage-limit pane choice and no permission', async () => {
    const rows = (await getConversationsPendingInputFeed({
      resolveSessionFile: async () => null,
      listSessionNames: async () => ['conv-limit-feed'],
    })).body as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('pendingPermission');
    expect(rows[0]).toMatchObject({
      name: 'limit-feed',
      pendingPaneChoice: { usageLimit: { resetsAt: 'Nov 8, 8pm (America/New_York)' } },
    });
  });

  it('conversation read reports the usageLimit kind', async () => {
    const body = (await getConversationRead('limit-feed', {
      resolveSessionFile: async () => null,
      tmuxSessionExists: async () => true,
    })).body as Record<string, unknown>;
    expect(body.pendingInputKinds).toEqual(['usageLimit']);
    expect(body.pendingInputCount).toBe(1);
    expect(body).not.toHaveProperty('pendingPermission');
  });
});
