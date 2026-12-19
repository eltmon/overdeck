import { describe, expect, it } from 'vitest';

import {
  checkTimelapsePackSize,
  findMissingPackFiles,
  MAX_PACKED_BYTES,
  MAX_UNPACKED_BYTES,
  REQUIRED_FILES,
} from '../../../packages/timelapse/scripts/package-policy.mjs';

describe('checkTimelapsePackSize', () => {
  it('passes sizes exactly at the limits (inclusive)', () => {
    const result = checkTimelapsePackSize({ size: MAX_PACKED_BYTES, unpackedSize: MAX_UNPACKED_BYTES });
    expect(result.ok).toBe(true);
  });

  it('fails one byte over the packed limit', () => {
    const result = checkTimelapsePackSize({ size: MAX_PACKED_BYTES + 1, unpackedSize: MAX_UNPACKED_BYTES });
    expect(result.ok).toBe(false);
  });

  it('fails one byte over the unpacked limit', () => {
    const result = checkTimelapsePackSize({ size: MAX_PACKED_BYTES, unpackedSize: MAX_UNPACKED_BYTES + 1 });
    expect(result.ok).toBe(false);
  });

  it('fails closed on an empty entry', () => {
    const result = checkTimelapsePackSize({});
    expect(result.ok).toBe(false);
    expect(result.message).toContain('could not be measured');
  });

  it('fails closed on a non-numeric size', () => {
    const result = checkTimelapsePackSize({ size: 'not-a-number', unpackedSize: MAX_UNPACKED_BYTES });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('could not be measured');
  });
});

describe('findMissingPackFiles', () => {
  const fullEntry = { files: REQUIRED_FILES.map((path) => ({ path })) };

  it('returns an empty list when every required file is present', () => {
    expect(findMissingPackFiles(fullEntry)).toEqual([]);
  });

  it('returns exactly the one absent path', () => {
    const entry = {
      files: fullEntry.files.filter((entry) => entry.path !== 'dist/timelapse.global.js'),
    };
    expect(findMissingPackFiles(entry)).toEqual(['dist/timelapse.global.js']);
  });

  it('returns every required file when files is missing', () => {
    expect(findMissingPackFiles({})).toEqual(REQUIRED_FILES);
  });
});
