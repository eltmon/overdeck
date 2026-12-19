import { describe, expect, it } from 'vitest';
import { MAX_VALIDATION_ERRORS, TimelapseDataError, validateTimelapseData, type TimelapseData } from '../core/schema.js';
import { isPacked, pack, packedEnvelopeErrors, unpack } from '../core/packed.js';
import { normalizeData } from '../core/mount.js';

function fixture(): TimelapseData {
  return {
    schemaVersion: 1,
    meta: { title: 'fixture', ref: 'abc123', refDate: 1_700_000_500 },
    events: [
      { t: 1_700_000_000, path: 'README.md', action: 'A', author: 'Ada', commit: 'c1' },
      { t: 1_700_000_000, path: 'src/index.ts', action: 'A', author: 'Ada', commit: 'c1' },
      { t: 1_700_000_100, path: 'src/index.ts', action: 'M', author: 'Grace', commit: 'c2' },
      // Author-less event.
      { t: 1_700_000_200, path: 'src/util.ts', action: 'A', commit: 'c3' },
      // Commit-less event.
      { t: 1_700_000_300, path: 'README.md', action: 'M', author: 'Ada' },
      { t: 1_700_000_400, path: 'src/util.ts', action: 'D', author: 'Grace', commit: 'c4' },
    ],
    milestones: [{ t: 1_700_000_000, label: 'Start', href: 'https://example.com' }],
    tracks: [{ id: 'cost', label: 'Cost', kind: 'heat', points: [{ t: 1_700_000_100, value: 2.5 }] }],
    attributes: { c1: { model: 'opus' } },
  };
}

function errorPaths(value: unknown): string[] {
  const result = validateTimelapseData(value);
  return result.ok ? [] : result.errors.map((e) => e.path);
}

describe('validateTimelapseData', () => {
  it('accepts valid data and returns it typed', () => {
    const data = fixture();
    const result = validateTimelapseData(data);
    expect(result).toEqual({ ok: true, data });
  });

  it('accepts minimal data with no optional fields', () => {
    expect(validateTimelapseData({ schemaVersion: 1, events: [] }).ok).toBe(true);
  });

  it('rejects a wrong schemaVersion', () => {
    expect(errorPaths({ ...fixture(), schemaVersion: 2 })).toEqual(['schemaVersion']);
  });

  it('rejects a non-finite or negative t', () => {
    const data = fixture();
    data.events[2] = { ...data.events[2], t: Number.NaN };
    expect(errorPaths(data)).toEqual(['events[2].t']);
    const negative = fixture();
    negative.events[0] = { ...negative.events[0], t: -1 };
    expect(errorPaths(negative)).toEqual(['events[0].t']);
    const infinite = fixture();
    infinite.milestones = [{ t: Number.POSITIVE_INFINITY, label: 'x' }];
    expect(errorPaths(infinite)).toEqual(['milestones[0].t']);
  });

  it('rejects a path with a leading slash or an empty path', () => {
    const data = fixture();
    data.events[1] = { ...data.events[1], path: '/etc/passwd' };
    expect(errorPaths(data)).toEqual(['events[1].path']);
    const empty = fixture();
    empty.events[1] = { ...empty.events[1], path: '' };
    expect(errorPaths(empty)).toEqual(['events[1].path']);
  });

  it('rejects an unknown action', () => {
    const data = fixture() as unknown as { events: Array<Record<string, unknown>> };
    data.events[3] = { ...data.events[3], action: 'R' };
    expect(errorPaths(data)).toEqual(['events[3].action']);
  });

  it('rejects unsorted events, naming the first out-of-order event', () => {
    const data = fixture();
    data.events[4] = { ...data.events[4], t: 1_700_000_050 };
    expect(errorPaths(data)).toEqual(['events[4].t']);
  });

  it('rejects a bad track kind', () => {
    const data = fixture() as unknown as { tracks: Array<Record<string, unknown>> };
    data.tracks[0] = { ...data.tracks[0], kind: 'line' };
    expect(errorPaths(data)).toEqual(['tracks[0].kind']);
  });

  it('rejects a non-object and a missing events array', () => {
    expect(errorPaths(null)).toEqual(['']);
    expect(errorPaths({ schemaVersion: 1 })).toEqual(['events']);
  });

  it('rejects non-string attribute values', () => {
    const data = { ...fixture(), attributes: { c1: { model: 3 } } };
    expect(errorPaths(data)).toEqual(['attributes["c1"]["model"]']);
  });

  it(`reports at most ${MAX_VALIDATION_ERRORS} errors`, () => {
    const events = Array.from({ length: 50 }, () => ({ t: -1, path: '/x', action: 'Z' }));
    const result = validateTimelapseData({ schemaVersion: 1, events });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toHaveLength(MAX_VALIDATION_ERRORS);
  });
});

describe('pack and unpack', () => {
  it('round-trips losslessly', () => {
    const data = fixture();
    const packed = pack(data);
    expect(unpack(packed)).toEqual(data);
  });

  it('stores the first commit t as absolute and later ones as deltas', () => {
    const packed = pack(fixture());
    expect(packed.commits.map((c) => c[0])).toEqual([1_700_000_000, 100, 100, 100, 100]);
  });

  it('groups events of one commit and interns paths and authors in first-seen order', () => {
    const packed = pack(fixture());
    expect(packed.format).toBe('overdeck-timelapse-packed');
    expect(packed.schemaVersion).toBe(1);
    expect(packed.paths).toEqual(['README.md', 'src/index.ts', 'src/util.ts']);
    expect(packed.authors).toEqual(['Ada', 'Grace', '']);
    expect(packed.commits[0]).toEqual([1_700_000_000, 0, 'c1', [0 * 4 + 0, 1 * 4 + 0]]);
    expect(packed.commits[2]).toEqual([100, 2, 'c3', [2 * 4 + 0]]);
    expect(packed.commits[3]).toEqual([100, 0, '', [0 * 4 + 1]]);
    expect(packed.commits[4]).toEqual([100, 1, 'c4', [2 * 4 + 2]]);
  });

  it('round-trips empty data without adding optional fields', () => {
    const data: TimelapseData = { schemaVersion: 1, events: [] };
    expect(unpack(pack(data))).toEqual(data);
    expect(Object.keys(unpack(pack(data)))).toEqual(['schemaVersion', 'events']);
  });

  it('survives JSON serialization', () => {
    const data = fixture();
    expect(unpack(JSON.parse(JSON.stringify(pack(data))))).toEqual(data);
  });

  it('throws on a change that the path table does not cover', () => {
    const packed = pack(fixture());
    packed.commits[0][3].push(99 * 4);
    expect(() => unpack(packed)).toThrow(RangeError);
  });

  it('recognizes the packed form', () => {
    expect(isPacked(pack(fixture()))).toBe(true);
    expect(isPacked(fixture())).toBe(false);
    expect(isPacked(null)).toBe(false);
  });
});

describe('packed envelope', () => {
  it('flags a wrong schemaVersion', () => {
    const packed = { ...pack(fixture()), schemaVersion: 2 } as any;
    expect(packedEnvelopeErrors(packed)).toEqual([{ path: 'schemaVersion', message: 'must be 1' }]);
  });

  it('flags a non-array table', () => {
    const packed = { ...pack(fixture()), commits: {} } as any;
    expect(packedEnvelopeErrors(packed)).toEqual([{ path: 'commits', message: 'must be an array' }]);
  });

  it('accepts empty tables', () => {
    expect(packedEnvelopeErrors(pack({ schemaVersion: 1, events: [] }))).toEqual([]);
  });

  it('makes normalizeData throw TimelapseDataError for both invalid payloads', () => {
    const wrongVersion = { ...pack(fixture()), schemaVersion: 2 } as any;
    const nonArrayTable = { ...pack(fixture()), commits: {} } as any;
    expect(() => normalizeData(wrongVersion)).toThrow(TimelapseDataError);
    expect(() => normalizeData(nonArrayTable)).toThrow(TimelapseDataError);
  });

  it('lets normalizeData accept a packed envelope with empty tables', () => {
    expect(normalizeData(pack({ schemaVersion: 1, events: [] }))).toEqual({ schemaVersion: 1, events: [] });
  });
});
