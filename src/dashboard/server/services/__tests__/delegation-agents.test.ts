import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { appendPipelineEntry } from '../../../../lib/cloister/pipeline-journal.js';
import { resolveProjectFromIssueSync } from '../../../../lib/projects.js';
import { deliverOnce, workStartNoticeOf, type MessageAgent } from '../delegation-agents.js';

vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: vi.fn(),
}));

const OPTS = { caller: 'github-reply', dedupKey: 'github:comment:1' };
const outcome = (fields: Partial<Awaited<ReturnType<MessageAgent>>>) => fields as Awaited<ReturnType<MessageAgent>>;

describe('deliverOnce', () => {
  it('sends once more without a key when the transport cannot enforce one', async () => {
    const onUnkeyedRetry = vi.fn();
    const messageAgent = vi
      .fn<MessageAgent>()
      .mockRejectedValueOnce(new Error('this pane cannot enforce a dedup key'))
      .mockResolvedValueOnce(outcome({ delivered: true }));
    await expect(deliverOnce(messageAgent, 'agent-web-42', 'hi', { ...OPTS, onUnkeyedRetry })).resolves.toBe('sent');
    expect(messageAgent.mock.calls).toEqual([
      ['agent-web-42', 'hi', 'github-reply', { dedupKey: 'github:comment:1' }],
      ['agent-web-42', 'hi', 'github-reply', {}],
    ]);
    expect(onUnkeyedRetry).toHaveBeenCalledTimes(1);
  });

  it('does not retry any other failure', async () => {
    const messageAgent = vi.fn<MessageAgent>().mockRejectedValue(new Error('no pane'));
    await expect(deliverOnce(messageAgent, 'agent-web-42', 'hi', OPTS)).resolves.toBe('failed');
    expect(messageAgent).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ delivered: true }, 'sent'],
    [{ delivered: false, queuedToMail: true }, 'saved'],
    [{ delivered: false }, 'failed'],
    [{ delivered: true, landedInSubagent: true }, 'failed'],
  ] as const)('reads %j as %s', async (fields, expected) => {
    const messageAgent = vi.fn<MessageAgent>().mockResolvedValue(outcome(fields as Partial<Awaited<ReturnType<MessageAgent>>>));
    await expect(deliverOnce(messageAgent, 'agent-web-42', 'hi', OPTS)).resolves.toBe(expected);
  });
});

describe('workStartNoticeOf (PAN-7729)', () => {
  let projectPath: string;
  let workspace: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'pan-7729-notice-'));
    workspace = join(projectPath, 'workspaces', 'feature-acme-7729');
    mkdirSync(workspace, { recursive: true });
    vi.mocked(resolveProjectFromIssueSync).mockReturnValue({ projectPath } as ReturnType<typeof resolveProjectFromIssueSync>);
  });
  afterEach(() => rmSync(projectPath, { recursive: true, force: true }));

  const journal = (type: 'handoff.abandoned' | 'handoff.deferred', data: Record<string, unknown>) =>
    appendPipelineEntry(workspace, { type, issueId: 'ACME-7729', source: 'complete-planning', data });

  it.each([
    ['handoff.abandoned', { outcome: 'failed', error: 'uncommitted files' }, 'not-started'],
    ['handoff.abandoned', { outcome: 'gave-up', error: 'still refused' }, 'not-started'],
    ['handoff.deferred', { error: 'ceiling reached' }, 'waiting'],
    ['handoff.deferred', { error: 'ceiling reached', deaconPaused: true }, 'held'],
    ['handoff.abandoned', { outcome: 'stood-down', reason: 'already running' }, null],
  ] as const)('reads a journaled %s %j as %s', (type, data, expected) => {
    journal(type, data);
    expect(workStartNoticeOf('ACME-7729')).toBe(expected);
  });

  it('is null without a journal entry', () => {
    expect(workStartNoticeOf('ACME-7729')).toBeNull();
  });

  it('is null without a project, or when the project cannot be resolved', () => {
    journal('handoff.abandoned', { outcome: 'failed' });
    vi.mocked(resolveProjectFromIssueSync).mockReturnValue(null);
    expect(workStartNoticeOf('ACME-7729')).toBeNull();
    vi.mocked(resolveProjectFromIssueSync).mockImplementation(() => { throw new Error('projects.yaml unreadable'); });
    expect(workStartNoticeOf('ACME-7729')).toBeNull();
  });
});
