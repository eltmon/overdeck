import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// The queue's own logic is the subject; the delivery door and the state door
// are both injected per call, so neither real module needs to load.
vi.mock('../../../lib/agents.js', () => ({
  messageAgent: vi.fn(async () => {}),
  getAgentState: vi.fn(() => null),
}));

vi.mock('../services/derived-issue-state.js', () => ({
  getDerivedIssueState: vi.fn(async () => null),
}));

import {
  enqueuePendingFeedbackDelivery,
  markPendingFeedbackDelivered,
  processPendingFeedbackDeliveries,
} from '../pending-feedback.js';

describe('pending feedback recovery (PAN-585)', () => {
  let queueFile: string;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setupQueueFile(): Promise<string> {
    const dir = join(tmpdir(), `pan-585-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    await mkdir(dir, { recursive: true });
    return join(dir, 'pending-feedback-deliveries.json');
  }

  it('replays still-relevant blocked review feedback on startup and clears the queue', async () => {
    queueFile = await setupQueueFile();

    await enqueuePendingFeedbackDelivery({
      issueId: 'PAN-585',
      agentId: 'agent-pan-585',
      kind: 'review-blocked',
      filePath: '/tmp/workspaces/feature-pan-585/.pan/feedback/001-review-agent-changes-requested.md',
      message: 'SPECIALIST FEEDBACK: review-agent reported BLOCKED for PAN-585',
      createdAt: '2026-04-27T06:00:00Z',
    }, { filePath: queueFile });

    const deliver = vi.fn(async () => {});
    const getAgentState = vi.fn(async () => ({ id: 'agent-pan-585' } as any));
    const getState = vi.fn(async () => ({ issueId: 'PAN-585', state: 'changes-requested' } as any));

    await processPendingFeedbackDeliveries({
      filePath: queueFile,
      now: Date.parse('2026-04-27T06:05:00Z'),
      _deliver: deliver,
      _getAgentState: getAgentState,
      _getState: getState,
    });

    expect(deliver).toHaveBeenCalledWith(
      'agent-pan-585',
      'SPECIALIST FEEDBACK: review-agent reported BLOCKED for PAN-585'
    );
    await expect(readFile(queueFile, 'utf-8')).rejects.toThrow();
  });

  it('keeps queued feedback while whether there is a pull request is not known (PAN-7396)', async () => {
    queueFile = await setupQueueFile();
    await enqueuePendingFeedbackDelivery({
      issueId: 'PAN-585', agentId: 'agent-pan-585', kind: 'review-blocked', filePath: '/tmp/f.md', message: 'm', createdAt: '2026-04-27T06:00:00Z',
    }, { filePath: queueFile });
    const deliver = vi.fn(async () => {});

    await processPendingFeedbackDeliveries({
      filePath: queueFile,
      now: Date.parse('2026-04-27T06:05:00Z'),
      _deliver: deliver,
      _getAgentState: async () => ({ id: 'agent-pan-585' } as any),
      _getState: async () => ({ issueId: 'PAN-585', state: 'working', prUnknown: true }),
    });

    expect(deliver).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(queueFile, 'utf-8')).deliveries).toHaveLength(1);
  });

  it('keeps queued feedback when delivery still fails on startup', async () => {
    queueFile = await setupQueueFile();

    await enqueuePendingFeedbackDelivery({
      issueId: 'PAN-585',
      agentId: 'agent-pan-585',
      kind: 'test-failed',
      filePath: '/tmp/workspaces/feature-pan-585/.pan/feedback/002-test-agent-failed.md',
      message: 'SPECIALIST FEEDBACK: test-agent reported FAILED for PAN-585',
      createdAt: '2026-04-27T06:00:00Z',
    }, { filePath: queueFile });

    await processPendingFeedbackDeliveries({
      filePath: queueFile,
      now: Date.parse('2026-04-27T06:05:00Z'),
      _deliver: vi.fn(async () => { throw new Error('tmux unavailable'); }),
      _getAgentState: vi.fn(async () => ({ id: 'agent-pan-585' } as any)),
      _getState: vi.fn(async () => ({
        issueId: 'PAN-585',
        state: 'in-review',
        pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'none', checks: 'red', mergeable: null },
      } as any)),
    });

    const stored = JSON.parse(await readFile(queueFile, 'utf-8'));
    expect(stored.deliveries).toHaveLength(1);
    expect(stored.deliveries[0].kind).toBe('test-failed');
  });

  it('drops obsolete feedback once the derived state no longer needs redelivery', async () => {
    queueFile = await setupQueueFile();

    await enqueuePendingFeedbackDelivery({
      issueId: 'PAN-585',
      agentId: 'agent-pan-585',
      kind: 'review-failed',
      filePath: '/tmp/workspaces/feature-pan-585/.pan/feedback/003-review-agent-failed.md',
      message: 'SPECIALIST FEEDBACK: review-agent reported FAILED for PAN-585',
      createdAt: '2026-04-27T06:00:00Z',
    }, { filePath: queueFile });

    const deliver = vi.fn(async () => {});

    await processPendingFeedbackDeliveries({
      filePath: queueFile,
      now: Date.parse('2026-04-27T06:05:00Z'),
      _deliver: deliver,
      _getAgentState: vi.fn(async () => ({ id: 'agent-pan-585' } as any)),
      _getState: vi.fn(async () => ({ issueId: 'PAN-585', state: 'ready' } as any)),
    });

    expect(deliver).not.toHaveBeenCalled();
    await expect(readFile(queueFile, 'utf-8')).rejects.toThrow();
  });

  it('keeps queued feedback when the derived state cannot be read', async () => {
    queueFile = await setupQueueFile();

    await enqueuePendingFeedbackDelivery({
      issueId: 'PAN-585',
      agentId: 'agent-pan-585',
      kind: 'review-blocked',
      filePath: '/tmp/workspaces/feature-pan-585/.pan/feedback/004-review-agent-changes-requested.md',
      message: 'SPECIALIST FEEDBACK: review-agent reported BLOCKED for PAN-585',
      createdAt: '2026-04-27T06:00:00Z',
    }, { filePath: queueFile });

    const deliver = vi.fn(async () => {});

    await processPendingFeedbackDeliveries({
      filePath: queueFile,
      now: Date.parse('2026-04-27T06:05:00Z'),
      _deliver: deliver,
      _getAgentState: vi.fn(async () => ({ id: 'agent-pan-585' } as any)),
      // The forge was unreachable: an unreadable state is not "no longer
      // relevant", so the delivery survives to the next startup.
      _getState: vi.fn(async () => null),
    });

    expect(deliver).not.toHaveBeenCalled();
    const stored = JSON.parse(await readFile(queueFile, 'utf-8'));
    expect(stored.deliveries).toHaveLength(1);
  });

  it('removes a specific queue entry after successful immediate delivery', async () => {
    queueFile = await setupQueueFile();

    await enqueuePendingFeedbackDelivery({
      issueId: 'PAN-585',
      agentId: 'agent-pan-585',
      kind: 'review-blocked',
      filePath: '/tmp/a.md',
      message: 'first',
      createdAt: '2026-04-27T06:00:00Z',
    }, { filePath: queueFile });
    await enqueuePendingFeedbackDelivery({
      issueId: 'PAN-586',
      agentId: 'agent-pan-586',
      kind: 'test-failed',
      filePath: '/tmp/b.md',
      message: 'second',
      createdAt: '2026-04-27T06:00:00Z',
    }, { filePath: queueFile });

    await markPendingFeedbackDelivered('PAN-585', 'review-blocked', { filePath: queueFile });

    const stored = JSON.parse(await readFile(queueFile, 'utf-8'));
    expect(stored.deliveries).toHaveLength(1);
    expect(stored.deliveries[0].issueId).toBe('PAN-586');
  });
});
