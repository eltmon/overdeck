/**
 * Tests for `pan conversations current` (PAN-1520, PAN-6385).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';

vi.mock('chalk', () => {
  const identity = (s: unknown) => String(s);
  const chalk = new Proxy(identity, {
    get: () => new Proxy(identity, { get: () => identity }),
  });
  return { default: chalk };
});

vi.mock('../../../../lib/conversations/current.js', () => ({
  resolveCurrentConversation: vi.fn(),
  currentTmuxSession: vi.fn(() => Promise.resolve('conv-test')),
}));

vi.mock('../../../../lib/projects.js', () => ({
  getProjectSync: vi.fn((key: string) => (key === 'edsresearch' ? { name: 'EdsResearch', path: '/home/u/Projects/edsresearch' } : null)),
  listProjectsSync: vi.fn(() => [
    { key: 'edsresearch', config: { name: 'EdsResearch', path: '/home/u/Projects/edsresearch' } },
  ]),
}));

afterEach(() => {
  vi.clearAllMocks();
});

function conversationFixture(overrides: Partial<LegacyConversation> = {}): LegacyConversation {
  return {
    id: 1,
    name: '20260620-1701',
    tmuxSession: 'conv-20260620-1701',
    status: 'active',
    cwd: '/home/u/Projects',
    issueId: null,
    createdAt: '2026-06-20T00:00:00Z',
    endedAt: null,
    lastAttachedAt: null,
    claudeSessionId: null,
    title: 'Current conversation',
    titleSource: null,
    titleSeed: null,
    totalCost: 0,
    totalTokens: 0,
    archivedAt: null,
    model: 'claude-opus-4-8',
    effort: null,
    forkStatus: null,
    forkError: null,
    harness: 'claude-code',
    deliveryMethod: null,
    spawnError: null,
    handoffDocPath: null,
    handoffTargetConvId: null,
    forkFallbackReason: null,
    clearedToConvId: null,
    forkRequest: null,
    forkRetryCount: 0,
    workspaceId: null,
    projectKey: null,
    bareContext: false,
    skipClaudeMd: false,
    skillOverrides: null,
    parentConversationId: null,
    parentConversationName: null,
    ...overrides,
  } as LegacyConversation;
}

describe('currentAction', () => {
  it('prints the Project line for an assigned, registered project', async () => {
    const { resolveCurrentConversation } = await import('../../../../lib/conversations/current.js');
    vi.mocked(resolveCurrentConversation).mockResolvedValue(
      conversationFixture({ projectKey: 'edsresearch' }),
    );

    const { currentAction } = await import('../current.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await currentAction({});

    const output = logs.join('\n');
    expect(output).toContain('EdsResearch (edsresearch) · assigned');
  });

  it('emits project.key in --json and keeps existing fields', async () => {
    const { resolveCurrentConversation } = await import('../../../../lib/conversations/current.js');
    vi.mocked(resolveCurrentConversation).mockResolvedValue(
      conversationFixture({ projectKey: 'edsresearch' }),
    );

    const { currentAction } = await import('../current.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await currentAction({ json: true });

    const parsed = JSON.parse(logs.join(''));
    expect(parsed.project.key).toBe('edsresearch');
    expect(parsed.name).toBe('20260620-1701');
    expect(parsed.cwd).toBe('/home/u/Projects');
    expect(parsed.projectKey).toBe('edsresearch');
  });

  it('keeps today’s null-conversation output for --json and exits 1 for human output', async () => {
    const { resolveCurrentConversation } = await import('../../../../lib/conversations/current.js');
    vi.mocked(resolveCurrentConversation).mockResolvedValue(null);

    const { currentAction } = await import('../current.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await currentAction({ json: true });
    const parsed = JSON.parse(logs.join(''));
    expect(parsed).toEqual({ conversation: null, tmuxSession: 'conv-test' });

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(currentAction({})).rejects.toThrow('exit 1');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy.mock.calls.join('\n')).toContain('Could not determine the current conversation.');
  });
});
