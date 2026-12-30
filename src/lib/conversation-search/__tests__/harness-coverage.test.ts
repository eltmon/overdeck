import { getRuntimeBehavior, KNOWN_HARNESSES, type RuntimeName } from '@overdeck/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import {
  beginHarnessCoverage,
  forgetTranscriptCoverage,
  getHarnessCoverage,
  harnessIndexStates,
  missingHarnesses,
  recordTranscriptCoverage,
  resetHarnessCoverage,
} from '../harness-coverage.js';

const file = (harness: RuntimeName, name: string) => ({ harness, path: `/made-up/${harness}/${name}.jsonl`, mtimeMs: 0 });
const sweep = (transcripts: ReturnType<typeof file>[], withoutCursor: ReturnType<typeof file>[] = [], unreadable: RuntimeName[] = []) =>
  beginHarnessCoverage({ transcripts, withoutCursor: withoutCursor.map(({ path }) => path), unreadable: new Set(unreadable) });
const rowOf = (harness: RuntimeName) => getHarnessCoverage()?.find((row) => row.harness === harness);
const stateOf = (harness: RuntimeName) => harnessIndexStates().find((row) => row.harness === harness);

afterEach(resetHarnessCoverage);

describe('harness coverage (PAN-2649 FR-8)', () => {
  it('counts a file as pending until it is indexed', () => {
    const [a, b] = [file('codex', 'a'), file('codex', 'b')];
    sweep([a, b], [a]);
    expect(rowOf('codex')).toEqual({ harness: 'codex', files: 2, indexed: 1, reason: 'pending', affected: 1 });
    recordTranscriptCoverage(a.path, 'indexed');
    expect(rowOf('codex')).toEqual({ harness: 'codex', files: 2, indexed: 2, reason: null, affected: 0 });
    expect(missingHarnesses()).toBeNull();
  });

  it('keeps a failed file through later sweeps until it is indexed or deleted', () => {
    const [a, b] = [file('muse', 'a'), file('muse', 'b')];
    sweep([a, b]);
    recordTranscriptCoverage(a.path, 'failed');
    recordTranscriptCoverage(b.path, 'failed');
    sweep([a, b], [a]);
    expect(rowOf('muse')).toMatchObject({ reason: 'failed', affected: 2, indexed: 0 });
    recordTranscriptCoverage(a.path, 'indexed');
    expect(missingHarnesses()?.text).toBe('Not fully searched: Muse Code (1 conversation could not be indexed).');
    forgetTranscriptCoverage(b.path);
    expect(missingHarnesses()).toBeNull();
  });

  it('says what will not pass by itself first: an unreadable folder, then waiting files, then failed ones', () => {
    const [a, b] = [file('pi', 'a'), file('pi', 'b')];
    sweep([a, b], [a]);
    recordTranscriptCoverage(b.path, 'failed');
    expect(rowOf('pi')).toMatchObject({ reason: 'pending', affected: 1 });
    sweep([a, b], [a], ['pi']);
    expect(rowOf('pi')).toMatchObject({ reason: 'unreadable' });
  });

  it('lists every harness with its folders for the settings card', () => {
    expect(stateOf('codex')).toMatchObject({ state: 'not checked yet', missing: false });
    sweep([file('codex', 'a'), file('codex', 'b')], [], ['pi']);
    expect(harnessIndexStates().map(({ harness, name }) => [harness, name])).toEqual([...KNOWN_HARNESSES].map((harness) => [harness, getRuntimeBehavior(harness as RuntimeName).displayName]));
    expect(stateOf('codex')).toMatchObject({ state: '2 of 2 indexed', missing: false });
    expect(stateOf('pi')).toMatchObject({ state: "folder can't be read", missing: true });
    expect(stateOf('grok')).toMatchObject({ state: 'no conversations found', missing: false });
    for (const row of harnessIndexStates()) expect(row.folders.length, row.harness).toBeGreaterThan(0);
  });
});
