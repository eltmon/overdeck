/** PAN-4166: which side decided last. */
import { describe, expect, it } from 'vitest';

import { decide } from '../combine-values.js';

type Value = string | undefined;
const run = (base: Value, local: Value, upstream: Value, earlierLocal: Value[] = [local], earlierUpstream: Value[] = [upstream]) =>
  decide<Value>({ base, local, upstream, earlier: { local: earlierLocal, upstream: earlierUpstream } });

describe('decide', () => {
  it.each<[string, Value, Value, Value, Value]>([
    ['only local changed', 'a', 'b', 'a', 'b'],
    ['only upstream changed', 'a', 'a', 'b', 'b'],
    ['both made the same change', 'a', 'b', 'b', 'b'],
    ['upstream added', undefined, undefined, 'x', 'x'],
    ['local removed', 'x', undefined, 'x', undefined],
  ])('%s', (_name, base, local, upstream, value) => {
    expect(run(base, local, upstream)).toEqual({ value });
  });

  it('refuses two different changes', () => {
    expect(run('a', 'b', 'c')).toBeNull();
  });

  it('keeps a removal by the side that added the value, when the other side only received it', () => {
    expect(run(undefined, undefined, 'x', ['x', undefined], ['x'])).toEqual({ value: undefined });
    expect(run(undefined, 'x', undefined, ['x'], ['x', undefined])).toEqual({ value: undefined });
  });

  it('is not misled by versions from before the first change', () => {
    expect(run(undefined, undefined, 'x', ['x', undefined], [undefined, undefined, 'x'])).toEqual({ value: undefined });
    expect(run('a', 'a', 'b', ['a', 'a'], ['a', 'b'])).toEqual({ value: 'b' });
  });

  it('takes the later of two changes when the other side has the earlier one', () => {
    expect(run('a', 'c', 'b', ['b', 'c'], ['b'])).toEqual({ value: 'c' });
    expect(run('a', 'b', 'c', ['b'], ['b', 'c'])).toEqual({ value: 'c' });
  });

  it('refuses when each side moved on from what the other has now', () => {
    expect(run('a', 'c', 'b', ['b', 'c'], ['c', 'b'])).toBeNull();
  });
});
