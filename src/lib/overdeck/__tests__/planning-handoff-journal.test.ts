import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readPipelineJournal } from '../../cloister/pipeline-journal.js';
import { journalHandoffRequest, journalHandoffStoodDown } from '../planning-handoff-journal.js';

describe('journalHandoffRequest (PAN-5498)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-5498-handoff-journal-'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('returns true and leaves handoff.requested on disk when the journal is writable', () => {
    const workspace = join(root, 'ws');
    mkdirSync(workspace);
    expect(journalHandoffRequest(workspace, 'pan-5498')).toBe(true);
    expect(readPipelineJournal(workspace).map((e) => e.type)).toEqual(['handoff.requested']);
  });

  it('returns false and warns when the journal write never reaches disk', () => {
    const workspace = join(root, 'ws');
    mkdirSync(workspace);
    // A file where the .overdeck directory should be makes the append fail; the
    // journal swallows that error, so only the readback can notice.
    writeFileSync(join(workspace, '.overdeck'), 'not a directory');
    expect(journalHandoffRequest(workspace, 'pan-5498')).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('did not reach the pipeline journal'));
  });

  it('returns false for a missing workspace', () => {
    expect(journalHandoffRequest(join(root, 'missing'), 'pan-5498')).toBe(false);
    expect(journalHandoffRequest(null, 'pan-5498')).toBe(false);
  });
});

describe('journalHandoffStoodDown (PAN-6320, PAN-6516)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-6516-handoff-journal-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('records an approval hold as stood down with the operator-approval reason', () => {
    const workspace = join(root, 'ws');
    mkdirSync(workspace);
    journalHandoffStoodDown(workspace, 'pan-1', {
      workAgentSpawned: false,
      workAgentSkipReason: 'approval-required',
      workAgentError: 'PAN-1 needs an operator before work starts: workflow feature@1 requires operator approval of design.',
    });
    const entries = readPipelineJournal(workspace).filter((e) => e.type === 'handoff.abandoned');
    expect(entries).toHaveLength(1);
    expect(entries[0]!.data).toEqual({
      outcome: 'stood-down',
      reason: 'operator approval required: PAN-1 needs an operator before work starts: workflow feature@1 requires operator approval of design.',
    });
  });

  it('keeps the already-running reason for a second start', () => {
    const workspace = join(root, 'ws');
    mkdirSync(workspace);
    journalHandoffStoodDown(workspace, 'pan-1', { workAgentSpawned: false, workAgentSkipReason: 'already-running', workAgentError: 'agent-pan-1 is running' });
    const [entry] = readPipelineJournal(workspace).filter((e) => e.type === 'handoff.abandoned');
    expect(entry!.data).toEqual({ outcome: 'stood-down', reason: 'a work agent is already running: agent-pan-1 is running' });
  });
});
