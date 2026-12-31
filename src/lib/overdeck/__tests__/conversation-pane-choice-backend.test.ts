/**
 * PAN-5169 / PAN-5681: `claudeConversationPaneChoice` parses the screen its
 * caller already read and never reads the pane itself, so the polled reads
 * cost no extra capture on either backend. The answer reads and keys the pane
 * through the host's terminal backend, so a Herdr pane is answerable.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CLAUDE_RESUME_QUESTION_NEW } from '../../../../tests/fixtures/claude-resume-question.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-5681-conv-pane-choice-'));
process.env.OVERDECK_HOME = TEST_HOME;

const io = vi.hoisted(() => ({
  backend: 'herdr' as const,
  read: vi.fn<(lines: number) => Promise<string>>(),
  sendKey: vi.fn(async (_key: string) => undefined),
  pressSendNow: vi.fn(async () => undefined),
}));
const resolveAgentPaneIo = vi.hoisted(() => vi.fn(async () => io));
vi.mock('../../terminal-backends/agent-pane-io.js', () => ({ resolveAgentPaneIo }));
vi.mock('../../../dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })),
}));

const { claudeConversationPaneChoice, handleConversationPaneChoiceAnswer } = await import('../conversation-pane-choice.js');
const { createConversation } = await import('../conversations.js');
const { closeOverdeckDatabase } = await import('../infra.js');
const { paneChoiceFromText } = await import('../../session-pane-choice.js');

const FIXTURE = readFileSync(
  new URL('../../__fixtures__/claude-code-usage-limit/weekly-limit-menu.txt', import.meta.url),
  'utf8',
);

const conv = (overrides: Record<string, unknown> = {}) =>
  ({ name: 'conv-x', tmuxSession: 'conv-x', harness: 'claude-code', ...overrides }) as Parameters<
    typeof claudeConversationPaneChoice
  >[0];

beforeEach(() => {
  resolveAgentPaneIo.mockClear();
  io.read.mockReset();
  io.sendKey.mockClear();
});

afterAll(() => {
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('claudeConversationPaneChoice', () => {
  it('parses the supplied screen without reading the pane', () => {
    const choice = claudeConversationPaneChoice(conv(), FIXTURE);
    expect(choice?.usageLimit?.resetsAt).toBe('Nov 8, 8pm (America/New_York)');
    expect(resolveAgentPaneIo).not.toHaveBeenCalled();
  });

  // PaneChoiceCard.test.tsx renders this same choice (PAN-8357).
  it('names only the summary option as recommended on the new resume question', () => {
    const choice = claudeConversationPaneChoice(conv(), CLAUDE_RESUME_QUESTION_NEW);
    expect(choice?.options).toEqual([
      { number: 1, label: 'Resume from summary', recommended: true },
      { number: 2, label: 'Resume full session as-is', recommended: false },
      { number: 3, label: "Don't ask again", recommended: false },
    ]);
  });

  it('resolves null when the screen could not be read', () => {
    expect(claudeConversationPaneChoice(conv(), null)).toBeNull();
    expect(resolveAgentPaneIo).not.toHaveBeenCalled();
  });

  it('resolves null for a codex conversation', () => {
    expect(claudeConversationPaneChoice(conv({ harness: 'codex' }), FIXTURE)).toBeNull();
  });
});

describe('handleConversationPaneChoiceAnswer on a Herdr pane', () => {
  createConversation({ name: 'conv-limit', tmuxSession: 'conv-limit', cwd: TEST_HOME, harness: 'claude-code' });

  it('sends the chosen option through the backend pane keys', async () => {
    const signature = paneChoiceFromText(FIXTURE)!.signature;
    io.read.mockResolvedValueOnce(FIXTURE).mockResolvedValueOnce('● Stopped. Waiting for the limit to reset.\n');
    const result = await handleConversationPaneChoiceAnswer('conv-limit', { selectedIndex: 2, signature }, {
      sleep: async () => undefined,
    });
    expect(result).toEqual({ body: { ok: true, answeredLabel: 'Switch to usage credits' } });
    expect(resolveAgentPaneIo).toHaveBeenCalledWith('conv-limit');
    expect(io.sendKey.mock.calls.map((call) => call[0])).toEqual(['Down', 'Down', 'Enter']);
  });

  it('refuses without keys when the menu on screen changed', async () => {
    io.read.mockResolvedValue(FIXTURE.replace('Nov 8, 8pm\n', 'Nov 9, 8pm\n'));
    const result = await handleConversationPaneChoiceAnswer('conv-limit', {
      selectedIndex: 0,
      signature: paneChoiceFromText(FIXTURE)!.signature,
    }, { sleep: async () => undefined });
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('menu-changed');
    expect(io.sendKey).not.toHaveBeenCalled();
  });
});
