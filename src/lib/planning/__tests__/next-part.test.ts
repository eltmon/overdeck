import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const project = vi.hoisted(() => ({ workspace: null as string | null, broken: false }));
vi.mock('../../overdeck/issue-projects.js', () => ({
  getIssueWorkspacePath: () => {
    if (project.broken) throw new Error('projects.yaml cannot be read');
    return project.workspace;
  },
}));

import { appendPipelineEntry, lastPipelineEntry, pipelineJournalPath } from '../../cloister/pipeline-journal.js';
import { nextPartOfIssue, readNextPart, readRequestedParts, type NextPart } from '../next-part.js';

const PART_2: NextPart = { part: 2, mergedPart: 1, mergedPr: 8420, mergedPrUrl: 'https://github.com/o/r/pull/8420', closedItems: ['one', 'two'] };
const PART_3: NextPart = { part: 3, mergedPart: 2, mergedPr: 8431, mergedPrUrl: 'https://github.com/o/r/pull/8431', closedItems: ['three'] };

let workspace: string;
const request = (data: unknown) => appendPipelineEntry(workspace, { type: 'part.next-requested', issueId: 'PAN-1', data: data as Record<string, unknown> });
const merged = () => appendPipelineEntry(workspace, { type: 'merge.completed', issueId: 'PAN-1' });

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'pan-8466-facts-'));
  project.workspace = workspace;
  project.broken = false;
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

describe('the journal facts of a next part (PAN-8466)', () => {
  it('answers nothing without an entry, also after a merge', () => {
    expect(readNextPart(workspace)).toBeNull();
    merged();
    expect(readNextPart(workspace)).toBeNull();
    expect(readRequestedParts(workspace)).toEqual([]);
  });

  it('answers the newest request, until a later merge ends it', () => {
    merged();
    request(PART_2);
    expect(readNextPart(workspace)).toEqual(PART_2);
    merged();
    expect(readNextPart(workspace)).toBeNull();
    request(PART_3);
    expect(readNextPart(workspace)).toEqual(PART_3);
    expect(readRequestedParts(workspace)).toEqual([PART_2, PART_3]);
  });

  it('keeps one request for each merged pull request, and its last entry wins', () => {
    request(PART_2);
    request({ ...PART_2, notes: '.overdeck/part-2-notes.md' });
    expect(readRequestedParts(workspace)).toEqual([{ ...PART_2, notes: '.overdeck/part-2-notes.md' }]);
  });

  it('ignores a broken entry, and a notes path that is not the one of the door', () => {
    request(PART_2);
    request({ ...PART_3, part: 'three' });
    request({ ...PART_3, mergedPr: -1 });
    request(undefined);
    expect(readNextPart(workspace)).toEqual(PART_2);
    request({ ...PART_2, closedItems: ['one', 7], notes: '../../secret' });
    expect(readNextPart(workspace)).toEqual({ ...PART_2, closedItems: ['one'] });
  });

  it('leaves the merge as the last pipeline step', () => {
    merged();
    request(PART_2);
    expect(lastPipelineEntry(workspace)?.type).toBe('merge.completed');
  });

  it('reads the workspace of the issue and never throws', () => {
    request(PART_2);
    expect(nextPartOfIssue('PAN-1')).toEqual(PART_2);
    project.workspace = null;
    expect(nextPartOfIssue('PAN-1')).toBeNull();
    project.broken = true;
    expect(nextPartOfIssue('PAN-1')).toBeNull();
    project.broken = false;
    project.workspace = workspace;
    rmSync(pipelineJournalPath(workspace));
    mkdirSync(pipelineJournalPath(workspace));
    writeFileSync(join(pipelineJournalPath(workspace), 'x'), '');
    expect(nextPartOfIssue('PAN-1')).toBeNull();
  });
});
