import { getRuntimeBehavior, KNOWN_HARNESSES, type RuntimeName } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  beginHarnessCoverage,
  forgetTranscriptCoverage,
  getHarnessCoverage,
  harnessIndexStates,
  missingHarnesses,
  recordTranscriptCoverage,
  resetHarnessCoverage,
  trackTranscriptCoverage,
} from '../harness-coverage.js';

const lookup = vi.hoisted(() => ({ harness: null as Promise<string | null> | null }));
vi.mock('../transcript-sources.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transcript-sources.js')>()),
  harnessOfTranscript: () => lookup.harness,
}));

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

  it('keeps an indexed file indexed when a later sweep finds no cursor for it, as for a file without a complete line', () => {
    const a = file('codex', 'a');
    sweep([a], [a]);
    recordTranscriptCoverage(a.path, 'indexed');
    sweep([a], [a]);
    expect(missingHarnesses()).toBeNull();
  });

  it('drops the result of a file that was deleted while it was indexed', () => {
    const a = file('codex', 'a');
    sweep([a]);
    const [first, second] = [trackTranscriptCoverage(a.path), trackTranscriptCoverage(a.path)];
    forgetTranscriptCoverage(a.path);
    first('failed');
    second('indexed');
    expect(rowOf('codex')).toMatchObject({ files: 0, reason: null });

    lookup.harness = new Promise(() => undefined);
    sweep([a]);
    trackTranscriptCoverage(a.path)('failed');
    expect(rowOf('codex')).toMatchObject({ files: 1, reason: 'failed' });
  });

  it('does not let a slow harness lookup overwrite a newer result', async () => {
    const a = file('codex', 'a');
    let answer = (_harness: string): void => undefined;
    lookup.harness = new Promise((resolve) => { answer = resolve; });
    sweep([]);
    recordTranscriptCoverage(a.path, 'failed');
    sweep([a]);
    recordTranscriptCoverage(a.path, 'indexed');
    answer('codex');
    await new Promise((resolve) => setImmediate(resolve));
    expect(rowOf('codex')).toMatchObject({ files: 1, indexed: 1, reason: null });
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
