/**
 * The append-only per-issue pipeline journal.
 *
 * The contract under test is narrow on purpose: append, read, last-by-prefix,
 * one event per append, and a write failure that never reaches the caller.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const notifySpy = vi.fn();
vi.mock('../../pipeline-notifier.js', () => ({
  notifyPipeline: (event: unknown) => notifySpy(event),
}));

const {
  appendPipelineEntry,
  clearPipelineJournalCache,
  isHousekeepingEntry,
  isPipelineStepEntry,
  lastPipelineEntry,
  lastPipelineStep,
  openStackReclaim,
  pipelineRunInFlight,
  reclaimRestoresOnTurn,
  reclaimedInEpisode,
  pipelineJournalPath,
  readPipelineJournal,
  tryReadPipelineJournal,
} = await import('../pipeline-journal.js');

let workspace: string;

beforeEach(() => {
  notifySpy.mockClear();
  workspace = mkdtempSync(join(tmpdir(), 'pipeline-journal-'));
});

afterEach(() => {
  try { chmodSync(join(workspace, '.overdeck'), 0o755); } catch { /* not every case locks it */ }
  rmSync(workspace, { recursive: true, force: true });
});

describe('appendPipelineEntry', () => {
  it('creates the runtime dir and the file on the first append', () => {
    expect(existsSync(join(workspace, '.overdeck'))).toBe(false);

    const entry = appendPipelineEntry(workspace, {
      type: 'verification.started',
      issueId: 'PAN-1',
      source: 'pan-done',
      data: { head: 'a7b64f7' },
    });

    expect(existsSync(pipelineJournalPath(workspace))).toBe(true);
    expect(entry.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(readFileSync(pipelineJournalPath(workspace), 'utf-8').endsWith('\n')).toBe(true);
  });

  it('round-trips entries in append order', () => {
    appendPipelineEntry(workspace, { type: 'review.requested', issueId: 'PAN-1', source: 'pan-done' });
    appendPipelineEntry(workspace, { type: 'review.dispatched', issueId: 'PAN-1', data: { launched: 4 } });

    const entries = readPipelineJournal(workspace);
    expect(entries.map((e) => e.type)).toEqual(['review.requested', 'review.dispatched']);
    expect(entries[1].data).toEqual({ launched: 4 });
  });

  it('fires one pipeline.entry event per append', () => {
    const entry = appendPipelineEntry(workspace, { type: 'merge.attempted', issueId: 'PAN-2' });
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledWith({ type: 'pipeline.entry', issueId: 'PAN-2', entry });
  });

  it('never throws when the journal cannot be written, and still fires the event', () => {
    mkdirSync(join(workspace, '.overdeck'), { recursive: true });
    chmodSync(join(workspace, '.overdeck'), 0o500);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const entry = appendPipelineEntry(workspace, { type: 'verification.failed', issueId: 'PAN-3' });

    expect(entry.type).toBe('verification.failed');
    expect(warn).toHaveBeenCalled();
    expect(notifySpy).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('readPipelineJournal', () => {
  it('returns an empty list when nothing was ever appended', () => {
    expect(readPipelineJournal(workspace)).toEqual([]);
  });

  it('skips a malformed line instead of failing the whole read', () => {
    appendPipelineEntry(workspace, { type: 'review.requested', issueId: 'PAN-1' });
    appendFileSync(pipelineJournalPath(workspace), '{"at":"2026-01-01T00:00:00Z","typ\n', 'utf-8');
    appendPipelineEntry(workspace, { type: 'review.dispatched', issueId: 'PAN-1' });

    expect(readPipelineJournal(workspace).map((e) => e.type)).toEqual(['review.requested', 'review.dispatched']);
  });

  it('starts a fresh line after a torn last line, so the next entry is not lost (#4035 review)', () => {
    appendPipelineEntry(workspace, { type: 'uat.verdict', issueId: 'PAN-1', data: { status: 'failed' } });
    // A crash mid-write: a partial line with no trailing newline.
    appendFileSync(pipelineJournalPath(workspace), '{"at":"2026-01-01T00:00:00Z","type":"uat.ver', 'utf-8');
    appendPipelineEntry(workspace, { type: 'uat.verdict', issueId: 'PAN-1', data: { status: 'passed' } });

    expect(readPipelineJournal(workspace).map((e) => e.data?.status)).toEqual(['failed', 'passed']);
    expect(readFileSync(pipelineJournalPath(workspace), 'utf-8').endsWith('\n')).toBe(true);
  });

  it('adds no blank line when the file already ends in a newline', () => {
    appendPipelineEntry(workspace, { type: 'review.requested', issueId: 'PAN-1' });
    appendPipelineEntry(workspace, { type: 'review.dispatched', issueId: 'PAN-1' });

    expect(readFileSync(pipelineJournalPath(workspace), 'utf-8').split('\n')).toHaveLength(3);
  });

  it('honours limit by keeping the newest entries', () => {
    for (const type of ['review.requested', 'review.dispatched', 'review.verdict'] as const) {
      appendPipelineEntry(workspace, { type, issueId: 'PAN-1' });
    }
    expect(readPipelineJournal(workspace, { limit: 2 }).map((e) => e.type))
      .toEqual(['review.dispatched', 'review.verdict']);
  });
});

describe('tryReadPipelineJournal (PAN-5648 journal-read-null.ac1)', () => {
  it('returns null when the journal path is a directory, but readPipelineJournal falls back to []', () => {
    mkdirSync(pipelineJournalPath(workspace), { recursive: true });

    expect(tryReadPipelineJournal(workspace)).toBeNull();
    expect(readPipelineJournal(workspace)).toEqual([]);
  });

  it('returns [] from both when the journal is simply missing', () => {
    expect(tryReadPipelineJournal(workspace)).toEqual([]);
    expect(readPipelineJournal(workspace)).toEqual([]);
  });

  it('returns null (fail-closed) on non-ENOENT stat errors while readPipelineJournal falls back to [] (PAN-6482)', () => {
    // A real ENOTDIR: .overdeck is a file, so stat of .overdeck/pipeline.jsonl fails with ENOTDIR.
    const blocked = mkdtempSync(join(tmpdir(), 'pan-6482-journal-'));
    try {
      writeFileSync(join(blocked, '.overdeck'), 'not a directory');
      expect(tryReadPipelineJournal(blocked)).toBeNull();
      expect(readPipelineJournal(blocked)).toEqual([]);
    } finally {
      rmSync(blocked, { recursive: true, force: true });
    }

    // EACCES and EIO, injected; each also evicts the cached copy of the journal.
    appendPipelineEntry(workspace, { type: 'review.dispatched', issueId: 'PAN-1' });
    for (const code of ['EACCES', 'EIO']) {
      expect(tryReadPipelineJournal(workspace)).toHaveLength(1);
      const statSpy = vi.spyOn(fs, 'statSync').mockImplementationOnce(() => {
        throw Object.assign(new Error(code), { code });
      });
      try {
        expect(tryReadPipelineJournal(workspace)).toBeNull();
      } finally {
        statSpy.mockRestore();
      }
      const readSpy = vi.spyOn(fs, 'readFileSync');
      try {
        expect(tryReadPipelineJournal(workspace)).toHaveLength(1);
        expect(readSpy.mock.calls.some((call) => call[0] === pipelineJournalPath(workspace))).toBe(true);
      } finally {
        readSpy.mockRestore();
      }
    }
  });
});

describe('lastPipelineEntry', () => {
  it('returns the last entry overall with no prefix', () => {
    appendPipelineEntry(workspace, { type: 'review.dispatched', issueId: 'PAN-1' });
    appendPipelineEntry(workspace, { type: 'verification.failed', issueId: 'PAN-1' });
    expect(lastPipelineEntry(workspace)?.type).toBe('verification.failed');
  });

  it('returns the last entry matching a prefix', () => {
    appendPipelineEntry(workspace, { type: 'review.dispatched', issueId: 'PAN-1' });
    appendPipelineEntry(workspace, { type: 'verification.failed', issueId: 'PAN-1' });
    expect(lastPipelineEntry(workspace, 'review.')?.type).toBe('review.dispatched');
    expect(lastPipelineEntry(workspace, 'merge.')).toBeNull();
  });

  it('is null for a workspace with no journal', () => {
    expect(lastPipelineEntry(workspace)).toBeNull();
  });

  it('skips planning.finalized: review.dispatched then planning.finalized returns review.dispatched', () => {
    appendPipelineEntry(workspace, { type: 'review.dispatched', issueId: 'PAN-1' });
    appendPipelineEntry(workspace, { type: 'planning.finalized', issueId: 'PAN-1' });
    expect(lastPipelineEntry(workspace)?.type).toBe('review.dispatched');
    expect(lastPipelineStep(readPipelineJournal(workspace))?.type).toBe('review.dispatched');
    expect(lastPipelineEntry(workspace, 'planning.')?.type).toBe('planning.finalized');
  });
});

describe('journal read cache (PAN-6441 FR-2)', () => {
  const step = (type: string, i: number) => ({ type, issueId: 'PAN-1', source: 'test', data: { i } });

  it('caches parsed entries when mtime/size/ino are unchanged and invalidates on appendPipelineEntry', () => {
    appendPipelineEntry(workspace, step('review.dispatched', 1));
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      expect(readPipelineJournal(workspace)).toHaveLength(1);
      expect(readPipelineJournal(workspace)).toHaveLength(1);
      expect(lastPipelineEntry(workspace)?.type).toBe('review.dispatched');
      const journalReads = () => readSpy.mock.calls.filter((call) => call[0] === pipelineJournalPath(workspace)).length;
      expect(journalReads()).toBe(1);

      appendPipelineEntry(workspace, step('review.verdict', 2));
      expect(readPipelineJournal(workspace).map((entry) => entry.type)).toEqual(['review.dispatched', 'review.verdict']);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('sees an append written by another process (size and mtime change)', () => {
    appendPipelineEntry(workspace, step('review.dispatched', 1));
    expect(readPipelineJournal(workspace)).toHaveLength(1);
    appendFileSync(pipelineJournalPath(workspace), `${JSON.stringify({ at: new Date().toISOString(), ...step('review.verdict', 2) })}\n`);
    expect(readPipelineJournal(workspace).map((entry) => entry.type)).toEqual(['review.dispatched', 'review.verdict']);
  });

  it('returns fresh array copies so caller mutation does not corrupt cache', () => {
    appendPipelineEntry(workspace, step('review.dispatched', 1));
    appendPipelineEntry(workspace, step('review.verdict', 2));
    const first = readPipelineJournal(workspace);
    first.length = 0;
    first.push({ at: 'x', type: 'bogus', issueId: 'PAN-9' });
    expect(readPipelineJournal(workspace).map((entry) => entry.type)).toEqual(['review.dispatched', 'review.verdict']);
    expect(readPipelineJournal(workspace, { limit: 1 }).map((entry) => entry.type)).toEqual(['review.verdict']);
  });

  it('forgets a deleted journal', () => {
    appendPipelineEntry(workspace, step('review.dispatched', 1));
    expect(readPipelineJournal(workspace)).toHaveLength(1);
    rmSync(pipelineJournalPath(workspace));
    expect(readPipelineJournal(workspace)).toEqual([]);
    clearPipelineJournalCache();
  });

  it('lastPipelineEntry reads from tail chunk on a >16KB journal without parsing early lines', () => {
    const lines: string[] = [];
    for (let i = 0; i < 400; i += 1) {
      lines.push(JSON.stringify({ at: new Date(i * 1000).toISOString(), ...step('review.dispatched', i) }));
    }
    lines.push(JSON.stringify({ at: new Date().toISOString(), ...step('review.verdict', 400) }));
    mkdirSync(join(workspace, '.overdeck'), { recursive: true });
    writeFileSync(pipelineJournalPath(workspace), `${lines.join('\n')}\n`);
    clearPipelineJournalCache(workspace);

    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      expect(lastPipelineEntry(workspace)?.type).toBe('review.verdict');
      expect(lastPipelineEntry(workspace, 'review.dispatched')?.data).toEqual({ i: 399 });
      expect(readSpy.mock.calls.filter((call) => call[0] === pipelineJournalPath(workspace))).toHaveLength(0);
      // A prefix that only an early line carries falls back to the full read.
      expect(lastPipelineEntry(workspace, 'nothing.')).toBeNull();
    } finally {
      readSpy.mockRestore();
    }
  });

  it('lastPipelineEntry falls back to the full journal when the tail holds no match', () => {
    const lines = [JSON.stringify({ at: new Date().toISOString(), ...step('review.dispatched', 0) })];
    for (let i = 1; i < 400; i += 1) {
      lines.push(JSON.stringify({ at: new Date().toISOString(), ...step('stack.reclaimed', i) }));
    }
    mkdirSync(join(workspace, '.overdeck'), { recursive: true });
    writeFileSync(pipelineJournalPath(workspace), `${lines.join('\n')}\n`);

    expect(lastPipelineEntry(workspace)?.type).toBe('review.dispatched');
  });
});

describe('isPipelineStepEntry (PAN-6144)', () => {
  it('is false for stack.reclaimed, planning.finalized and feedback.held, true for review.dispatched', () => {
    expect(isPipelineStepEntry({ type: 'stack.reclaimed' })).toBe(false);
    expect(isPipelineStepEntry({ type: 'planning.finalized' })).toBe(false);
    expect(isPipelineStepEntry({ type: 'feedback.held' })).toBe(false);
    expect(isPipelineStepEntry({ type: 'review.dispatched' })).toBe(true);
  });

  it('PAN-8472: waiting feedback that can arrive during a review is no step; a waiting review is', () => {
    for (const kind of ['ci', 'uat', 'verification', 'conflict']) {
      expect(isPipelineStepEntry({ type: 'feedback.waiting', data: { kind } })).toBe(false);
      expect(isPipelineStepEntry({ type: 'feedback.undelivered', data: { kind } })).toBe(false);
    }
    expect(isPipelineStepEntry({ type: 'feedback.waiting', data: { kind: 'review' } })).toBe(true);
  });

  it('PAN-4547: is false for close-out.deploy-observed, the automatic close-out anchor', () => {
    expect(isPipelineStepEntry({ type: 'close-out.deploy-observed' })).toBe(false);
  });
});

describe('pipelineRunInFlight (PAN-6464)', () => {
  it('does not expire a verification pass on age, CI failure or unrelated delivery', () => {
    const entries = [{ at: '2026-12-15T11:50:00.000Z', type: 'verification.passed' as const, issueId: 'PAN-1' }];
    expect(pipelineRunInFlight(entries)).toBe(true);
    const at = '2026-12-15T12:36:00.000Z';
    expect(pipelineRunInFlight([...entries,
      { issueId: 'PAN-1', at, type: 'verification.failed', data: { via: 'ci' } },
      { issueId: 'PAN-1', at, type: 'feedback.delivered' },
    ])).toBe(true);
  });

  it('respects a quick dispatch after an older terminal outcome until the next verdict', () => {
    const entries = [{ at: '2026-12-15T11:50:00.000Z', type: 'review.verdict' as const, issueId: 'PAN-1' }];
    const dispatched = '2026-12-15T12:00:00.000Z';
    expect(pipelineRunInFlight(entries, dispatched)).toBe(true);
    entries.push({ ...entries[0], at: '2026-12-15T12:36:00.000Z' });
    expect(pipelineRunInFlight(entries, dispatched)).toBe(false);
  });

  it('is true for a review.verdict-deferred tail and false for review.verdict, verification.failed and review.halted', () => {
    const at = '2026-12-15T11:59:00.000Z';
    expect(pipelineRunInFlight([{ at, type: 'review.verdict-deferred', issueId: 'PAN-1' }])).toBe(true);
    expect(pipelineRunInFlight([{ at, type: 'review.verdict', issueId: 'PAN-1' }])).toBe(false);
    expect(pipelineRunInFlight([{ at, type: 'verification.failed', issueId: 'PAN-1' }])).toBe(false);
    expect(pipelineRunInFlight([{ at, type: 'review.halted', issueId: 'PAN-1' }])).toBe(false);
  });

  it('skips a trailing feedback.held and decides from the review.dispatched entry beneath it', () => {
    const entries = [
      { at: '2026-12-15T11:59:00.000Z', type: 'review.dispatched' as const, issueId: 'PAN-1' },
      { at: '2026-12-15T11:59:30.000Z', type: 'feedback.held' as const, issueId: 'PAN-1' },
    ];
    expect(pipelineRunInFlight(entries)).toBe(true);
  });

  it('is false with no entries', () => {
    expect(pipelineRunInFlight([])).toBe(false);
  });
});

describe('housekeeping entries (PAN-5623)', () => {
  it('lastPipelineEntry without a prefix skips a trailing stack.reclaimed', () => {
    appendPipelineEntry(workspace, { type: 'blocked.declared', issueId: 'PAN-1' });
    appendPipelineEntry(workspace, { type: 'stack.reclaimed', issueId: 'PAN-1' });
    expect(lastPipelineEntry(workspace)?.type).toBe('blocked.declared');
  });

  it('lastPipelineEntry with the stack. prefix still finds the reclaim', () => {
    appendPipelineEntry(workspace, { type: 'blocked.declared', issueId: 'PAN-1' });
    appendPipelineEntry(workspace, { type: 'stack.reclaimed', issueId: 'PAN-1' });
    expect(lastPipelineEntry(workspace, 'stack.')?.type).toBe('stack.reclaimed');
  });

  it('lastPipelineEntry without a prefix is null when only stack.* entries exist', () => {
    appendPipelineEntry(workspace, { type: 'stack.reclaimed', issueId: 'PAN-1' });
    appendPipelineEntry(workspace, { type: 'stack.restored', issueId: 'PAN-1' });
    expect(lastPipelineEntry(workspace)).toBeNull();
  });

  it('lastPipelineStep returns the entry before a trailing stack.restored', () => {
    const entries = [
      { at: '2026-11-23T00:00:00.000Z', type: 'review.requested' as const, issueId: 'PAN-1' },
      { at: '2026-11-23T00:00:01.000Z', type: 'stack.reclaimed' as const, issueId: 'PAN-1' },
      { at: '2026-11-23T00:00:02.000Z', type: 'stack.restored' as const, issueId: 'PAN-1' },
    ];
    expect(lastPipelineStep(entries)?.type).toBe('review.requested');
    expect(lastPipelineStep(entries.slice(1))).toBeNull();
  });
});

describe('openStackReclaim and reclaimedInEpisode (PAN-5623)', () => {
  const at = (n: number) => `2026-11-23T00:00:0${n}.000Z`;
  const reclaim = (n: number, data: Record<string, unknown>) =>
    ({ at: at(n), type: 'stack.reclaimed' as const, issueId: 'PAN-1', data });

  it('returns the reclaim when a pipeline step follows it', () => {
    const entries = [
      reclaim(0, { containers: ['myn-feature-min-1144-api-1', 'myn-feature-min-1144-fe-1'], composeProject: 'myn-feature-min-1144' }),
      { at: at(1), type: 'verification.started' as const, issueId: 'PAN-1' },
    ];
    expect(openStackReclaim(entries)).toEqual({
      at: at(0),
      containers: ['myn-feature-min-1144-api-1', 'myn-feature-min-1144-fe-1'],
      composeProject: 'myn-feature-min-1144',
      reasons: ['gate-starvation'],
      latestAt: at(0),
      latestContainers: ['myn-feature-min-1144-api-1', 'myn-feature-min-1144-fe-1'],
      recordedServices: {},
    });
  });

  it('is null when a restore follows the reclaim', () => {
    const entries = [
      reclaim(0, { containers: ['a-api-1'] }),
      { at: at(1), type: 'stack.restored' as const, issueId: 'PAN-1' },
    ];
    expect(openStackReclaim(entries)).toBeNull();
  });

  it('returns the second reclaim when restored then reclaimed again', () => {
    const entries = [
      reclaim(0, { containers: ['a-api-1'] }),
      { at: at(1), type: 'stack.restored' as const, issueId: 'PAN-1' },
      reclaim(2, { containers: ['a-fe-1'] }),
    ];
    expect(openStackReclaim(entries)).toEqual({
      at: at(2),
      containers: ['a-fe-1'],
      composeProject: null,
      reasons: ['gate-starvation'],
      latestAt: at(2),
      latestContainers: ['a-fe-1'],
      recordedServices: {},
    });
  });

  it('is null for a reclaim with no usable container names', () => {
    expect(openStackReclaim([reclaim(0, { containers: [] })])).toBeNull();
    expect(openStackReclaim([reclaim(0, { containers: [1, '', null] })])).toBeNull();
    expect(openStackReclaim([reclaim(0, {})])).toBeNull();
  });

  it('merges every reclaim after the newest restore, with reasons and the newest entry (PAN-5250)', () => {
    const entries = [
      reclaim(0, { containers: ['A'] }),
      { at: at(1), type: 'stack.restored' as const, issueId: 'PAN-1' },
      reclaim(2, { containers: ['B'], reason: 'idle' }),
      reclaim(3, { containers: ['C'], composeProject: 'proj' }),
    ];
    const open = openStackReclaim(entries);
    expect(open?.containers).toEqual(['B', 'C']);
    expect(open?.reasons).toEqual(expect.arrayContaining(['idle', 'gate-starvation']));
    expect(open?.reasons).toHaveLength(2);
    expect(open?.latestContainers).toEqual(['C']);
    expect(open?.latestAt).toBe(at(3));
    expect(open?.at).toBe(at(3));
    expect(open?.composeProject).toBe('proj');
  });

  it('is null when the newest stack entry is a restore after several reclaims (PAN-5250)', () => {
    const entries = [
      reclaim(0, { containers: ['A'], reason: 'idle' }),
      reclaim(1, { containers: ['B'] }),
      { at: at(2), type: 'stack.restored' as const, issueId: 'PAN-1' },
    ];
    expect(openStackReclaim(entries)).toBeNull();
  });

  it('skips a reclaim with no usable names and keeps the valid one (PAN-5250)', () => {
    const open = openStackReclaim([reclaim(0, { containers: [] }), reclaim(1, { containers: ['a-fe-1'], reason: 'idle' })]);
    expect(open?.containers).toEqual(['a-fe-1']);
    expect(open?.reasons).toEqual(['idle']);
  });

  it('lists a container named by two open reclaims once (PAN-5250)', () => {
    const open = openStackReclaim([
      reclaim(0, { containers: ['a-fe-1', 'a-dev-1'], reason: 'idle' }),
      reclaim(1, { containers: ['a-api-1', 'a-fe-1'] }),
    ]);
    expect(open?.containers).toEqual(['a-fe-1', 'a-dev-1', 'a-api-1']);
    expect(open?.latestContainers).toEqual(['a-api-1', 'a-fe-1']);
  });

  it('reclaimRestoresOnTurn holds idle-only reclaims and restores memory reclaims (PAN-5250)', () => {
    expect(reclaimRestoresOnTurn(openStackReclaim([reclaim(0, { containers: ['a-fe-1'], reason: 'idle' })]))).toBe(false);
    expect(reclaimRestoresOnTurn(openStackReclaim([
      reclaim(0, { containers: ['a-fe-1'], reason: 'idle' }),
      reclaim(1, { containers: ['a-api-1'] }),
    ]))).toBe(true);
    expect(reclaimRestoresOnTurn(openStackReclaim([reclaim(0, { containers: ['a-api-1'], reason: 'gate-starvation' })]))).toBe(true);
    expect(reclaimRestoresOnTurn(null)).toBe(false);
  });

  it('records the service each reclaim entry paired with a container name (PAN-5250)', () => {
    const open = openStackReclaim([
      reclaim(0, { containers: ['x-dev-1'], services: ['dev'], reason: 'idle' }),
      reclaim(1, { containers: ['x-api-1'] }),
    ]);
    expect(open?.recordedServices).toEqual({ 'x-dev-1': 'dev' });
  });

  it('reclaimedInEpisode matches only the same episodeSince', () => {
    const entries = [reclaim(0, { containers: ['a-api-1'], episodeSince: '2026-11-23T00:00:00.000Z' })];
    expect(reclaimedInEpisode(entries, '2026-11-23T00:00:00.000Z')).toBe(true);
    expect(reclaimedInEpisode(entries, '2026-11-23T01:00:00.000Z')).toBe(false);
    expect(reclaimedInEpisode([], '2026-11-23T00:00:00.000Z')).toBe(false);
  });
});

describe('stack.evicted (PAN-6752, PAN-8174)', () => {
  const at = (n: number) => `2026-12-19T00:00:0${n}.000Z`;
  const reclaim = (n: number, containers: string[]) =>
    ({ at: at(n), type: 'stack.reclaimed' as const, issueId: 'MIN-1209', data: { containers } });
  const API = 'myn-feature-min-1209-api-1';
  const FE = 'myn-feature-min-1209-fe-1';
  const evicted = (n: number) => ({
    at: at(n), type: 'stack.evicted' as const, issueId: 'MIN-1209',
    data: { reason: 'bridge-pool-exhausted', composeProject: 'myn-feature-min-1209', containers: [API] },
  });
  const restored = (n: number) => ({ at: at(n), type: 'stack.restored' as const, issueId: 'MIN-1209' });

  it('is open until a restore, but an agent turn alone does not bring the stack back', () => {
    const open = openStackReclaim([evicted(0)]);
    expect(open).toMatchObject({ containers: [API], composeProject: 'myn-feature-min-1209', reasons: ['evicted'] });
    expect(reclaimRestoresOnTurn(open)).toBe(false);
    expect(openStackReclaim([evicted(0), restored(1)])).toBeNull();
  });

  it('keeps an earlier memory reclaim open, so the next turn brings the stack back', () => {
    const open = openStackReclaim([reclaim(0, [FE]), evicted(1)]);
    expect(open).toMatchObject({ containers: [FE, API], reasons: ['gate-starvation', 'evicted'] });
    expect(reclaimRestoresOnTurn(open)).toBe(true);
  });

  it('is merged with a later reclaim', () => {
    expect(openStackReclaim([evicted(0), reclaim(1, [FE])])?.containers).toEqual([API, FE]);
  });

  it('is a housekeeping entry with an activity label', async () => {
    expect(isHousekeepingEntry({ type: 'stack.evicted' })).toBe(true);
    const { JOURNAL_ACTIVITY_LABELS } = await import('../../flywheel/board.js');
    expect(JOURNAL_ACTIVITY_LABELS['stack.evicted']).toBe('stack brought down to free a network');
  });
});
