/**
 * PAN-7868 WI-2: a typed `/<skill>` sent to a conversation reaches the harness
 * in its own skill form; Claude Code gets the typed text.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listConversationSkillStates = vi.hoisted(() => vi.fn());
vi.mock('../../skill-overrides/conversation-scope.js', () => ({ listConversationSkillStates }));
vi.mock('../../agents.js', () => ({
  deliverAgentMessage: vi.fn(async () => ({ ok: true, path: 'tmux' })),
  injectPiConversationMemory: vi.fn(async (_ctx: unknown, message: string) => message),
}));
vi.mock('../../../dashboard/server/http-helpers.js', () => ({
  jsonResponse: vi.fn((body: unknown, options?: number | { status?: number }) => {
    const status = typeof options === 'number' ? options : options?.status ?? 200;
    return { status, body };
  }),
}));

let testHome: string;

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'pan-conv-message-skill-'));
  process.env.OVERDECK_HOME = testHome;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  listConversationSkillStates.mockReset().mockResolvedValue({
    skills: [{ name: 'pan-consolidate-conversations', enabled: true, userInvoked: false }],
  });
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function delivered(harness: 'claude-code' | 'codex', message: string): Promise<unknown> {
  const { createConversation } = await import('../conversations.js');
  const { handleConversationMessage } = await import('../conversation-message.js');
  createConversation({
    name: 'skill-conv', tmuxSession: 'conv-skill', cwd: '/tmp', harness, status: 'active', titleSource: 'manual', title: 'Manual',
  });
  const deliver = vi.fn(async (_session: string, _text: string) => ({ ok: true, path: 'tmux' as const }));
  await handleConversationMessage('skill-conv', { message }, {
    resolveSessionFile: async () => null,
    generateAiTitle: async () => {},
    ensureMainInputTarget: async () => ({ ok: true as const, inputTarget: 'main' as const }),
    conversationPendingPermission: async () => null,
    deliverAgentMessage: deliver as never,
    ensureOnCurrentClaudeAccount: async () => ({ outcome: 'not-stranded' }) as never,
  });
  return deliver.mock.calls[0]?.[1];
}

describe('handleConversationMessage typed skills (PAN-7868)', () => {
  it('sends $name to Codex and reads the conversation\'s own skills', async () => {
    expect(await delivered('codex', '/pan-consolidate-conversations last week')).toBe('$pan-consolidate-conversations last week');
    expect(listConversationSkillStates).toHaveBeenCalledWith({ conversationName: 'skill-conv' });
  });

  it('sends the typed text to Claude Code', async () => {
    expect(await delivered('claude-code', '/pan-consolidate-conversations last week')).toBe('/pan-consolidate-conversations last week');
  });

  it('converts a skill that follows an uploaded file', async () => {
    const dir = join(testHome, 'conversation-attachments', 'skill-conv');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'notes.txt');
    await writeFile(file, 'x');

    expect(await delivered('codex', `@${file}\n/pan-consolidate-conversations go`)).toBe(
      `Use the Read tool to inspect these attached files:\n- ${file}\n\nMessage:\n$pan-consolidate-conversations go`,
    );
  });

  it.each(['/usr/bin is missing', 'then /pan-consolidate-conversations'])('delivers %j as typed', async (message) => {
    expect(await delivered('codex', message)).toBe(message);
  });
});
