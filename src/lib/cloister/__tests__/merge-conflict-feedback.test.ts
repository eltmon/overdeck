/**
 * PAN-8472: a merge that failed on a conflict reaches the work agent through the
 * resolver, once for each commit. The journal is real, in a temporary workspace.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: () => undefined }));

import { sendMergeConflict, type MergeConflictDeps } from '../merge-conflict-feedback.js';
import { appendPipelineEntry, readPipelineJournal } from '../pipeline-journal.js';

const HEAD = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
const NOTES = 'CONFLICT in src/a.ts';

let workspace: string;

function makeDeps(overrides: Partial<MergeConflictDeps> = {}) {
  return {
    workspacePathFor: () => workspace,
    readHead: async () => HEAD,
    resolveTarget: vi.fn<MergeConflictDeps['resolveTarget']>(async () => ({ agentId: 'agent-pan-1' })),
    deliver: vi.fn<MergeConflictDeps['deliver']>(async () => ({ delivered: true, queuedToMail: false })),
    surfaceNeedsYou: vi.fn<MergeConflictDeps['surfaceNeedsYou']>(async () => undefined),
    probeConflictPaths: async () => ['src/a.ts'],
    ...overrides,
  };
}

const send = (deps: ReturnType<typeof makeDeps>) => sendMergeConflict('pan-1', NOTES, deps);

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'merge-conflict-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workspace, { recursive: true, force: true });
});

describe('sendMergeConflict', () => {
  it('asks the resolver, which resumes a stopped agent, and sends the notes under the patrol key (ac1)', async () => {
    const deps = makeDeps();

    expect(await send(deps)).toBe('sent');

    expect(deps.resolveTarget).toHaveBeenCalledExactlyOnceWith('PAN-1');
    const [agentId, message, dedupKey] = deps.deliver.mock.calls[0]!;
    expect([agentId, dedupKey]).toEqual(['agent-pan-1', 'conflict-repair:pan-1:aaaa1111']);
    expect(message).toContain('pan sync-main PAN-1');
    expect(message).toContain(`Conflict details: ${NOTES}`);
    expect(readPipelineJournal(workspace)).toEqual([expect.objectContaining({
      type: 'conflict.repair-requested',
      data: { head: 'aaaa1111', agentId: 'agent-pan-1', conflictPaths: ['src/a.ts'] },
    })]);
  });

  it('sends one message for one commit (ac2)', async () => {
    const deps = makeDeps();

    await send(deps);
    expect(await send(deps)).toBe('already-sent');

    expect(deps.deliver).toHaveBeenCalledOnce();
  });

  it('journals the message as waiting while memory is low, once (ac3)', async () => {
    const deps = makeDeps({ resolveTarget: vi.fn(async () => ({ waitsForMemory: true as const, reason: 'too little memory' })) });

    expect(await send(deps)).toBe('waiting');
    expect(await send(deps)).toBe('already-sent');

    expect(deps.deliver).not.toHaveBeenCalled();
    expect(deps.surfaceNeedsYou).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspace)).toEqual([expect.objectContaining({
      type: 'feedback.waiting',
      data: expect.objectContaining({ kind: 'conflict', head: 'aaaa1111', dedupKey: 'conflict-repair:pan-1:aaaa1111', message: expect.stringContaining(NOTES) }),
    })]);
  });

  it('raises Needs-you and leaves the agent stopped when it may not be resumed (ac4)', async () => {
    const deps = makeDeps({ resolveTarget: vi.fn(async () => ({ needsYou: true as const, reason: 'agent-pan-1 is paused by the operator' })) });

    expect(await send(deps)).toBe('needs-you');

    expect(deps.deliver).not.toHaveBeenCalled();
    expect(deps.surfaceNeedsYou).toHaveBeenCalledWith('PAN-1', expect.stringContaining('paused by the operator'), { head: 'aaaa1111' });
    expect(readPipelineJournal(workspace)).toEqual([expect.objectContaining({
      type: 'conflict.repair-escalated', data: { head: 'aaaa1111', reason: 'unreachable' },
    })]);
  });

  it('raises Needs-you when the message is not accepted', async () => {
    const deps = makeDeps({ deliver: vi.fn(async () => ({ delivered: false, queuedToMail: false, reason: 'dead pane' })) });

    expect(await send(deps)).toBe('needs-you');
    expect(deps.surfaceNeedsYou).toHaveBeenCalledWith('PAN-1', expect.stringContaining('dead pane'), { head: 'aaaa1111' });
  });

  it('still sends when the head cannot be read, and compares no entry with it', async () => {
    appendPipelineEntry(workspace, { type: 'conflict.repair-requested', issueId: 'PAN-1', data: { head: 'unknown' } });
    const deps = makeDeps({ readHead: async () => { throw new Error('offline'); } });

    expect(await send(deps)).toBe('sent');
    expect(deps.deliver.mock.calls[0]![2]).toBe('conflict-repair:pan-1:unknown');
  });
});
