/**
 * PAN-6258: laneNameOfRef / laneRefOfName resolve a lane ref to one conversation name.
 */
import { describe, expect, it } from 'vitest';

import { laneNameOfRef, laneRefOfName } from '../lane-ref.js';

describe('laneNameOfRef (PAN-6258)', () => {
  it('strips exactly one leading conv-', () => {
    expect(laneNameOfRef('20261221-1234')).toBe('20261221-1234');
    expect(laneNameOfRef('conv-20261221-1234')).toBe('20261221-1234');
    expect(laneNameOfRef('conv-conv-foo')).toBe('conv-foo');
    expect(laneNameOfRef('Conv-foo')).toBe('Conv-foo');
    expect(laneNameOfRef('conv-')).toBe('');
  });
});

describe('laneRefOfName (PAN-6258)', () => {
  it('is the inverse of laneNameOfRef', () => {
    expect(laneRefOfName('20261221-1234')).toBe('20261221-1234');
    expect(laneRefOfName('conv-foo')).toBe('conv-conv-foo');

    for (const name of ['20261221-1234', 'conv-foo', 'conv-conv-foo']) {
      expect(laneNameOfRef(laneRefOfName(name))).toBe(name);
    }
  });
});
