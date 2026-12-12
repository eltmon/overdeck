/**
 * PAN-6439 FR-11 — toJsonSafe copies a value with JSON.stringify + JSON.parse
 * semantics without building a string, and shares no object with its input.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { toJsonSafe } from '../json-safe.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function fixture() {
  // eslint-disable-next-line no-sparse-arrays
  const holed = [1, , 3];
  return {
    keep: 'text',
    gone: undefined,
    nested: { inner: undefined, value: 2, deeper: { list: [1, [2, undefined]] } },
    items: [undefined, 'a', null],
    sparse: Array(2),
    holed,
    notANumber: Number.NaN,
    infinite: Number.POSITIVE_INFINITY,
    when: new Date('2026-12-12T00:00:00.000Z'),
    fn: () => 1,
    selfJson: { x: 1, toJSON() { return this; } },
    boxed: Object(7) as number,
  };
}

describe('toJsonSafe', () => {
  it('matches a JSON round trip and fills every sparse index', () => {
    const input = fixture();
    const copy = toJsonSafe(input) as Record<string, unknown>;
    expect(copy).toEqual(JSON.parse(JSON.stringify(input)));
    const sparse = copy['sparse'] as unknown[];
    const holed = copy['holed'] as unknown[];
    expect(0 in sparse && 1 in sparse).toBe(true);
    expect(1 in holed).toBe(true);
    expect(holed).toEqual([1, null, 3]);
  });

  it('keeps an own __proto__ key as JSON.parse does', () => {
    const input = JSON.parse('{"__proto__": {"polluted": true}, "a": 1}') as Record<string, unknown>;
    const copy = toJsonSafe(input) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(copy, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(JSON.stringify(copy)).toBe(JSON.stringify(input));
  });

  it('shares no object with its input', () => {
    const input = { nested: { value: 1, list: [{ a: 1 }] } };
    const copy = toJsonSafe(input) as typeof input;
    input.nested.value = 2;
    input.nested.list[0]!.a = 2;
    input.nested.list.push({ a: 3 });
    expect(copy).toEqual({ nested: { value: 1, list: [{ a: 1 }] } });
  });

  it('throws TypeError on a cycle', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic['self'] = cyclic;
    expect(() => toJsonSafe(cyclic)).toThrow(TypeError);
  });

  it('allows the same object twice when it is not a cycle', () => {
    const shared = { a: 1 };
    expect(toJsonSafe({ left: shared, right: shared })).toEqual({ left: { a: 1 }, right: { a: 1 } });
  });

  it('never calls JSON.stringify or JSON.parse', () => {
    const stringify = vi.spyOn(JSON, 'stringify');
    const parse = vi.spyOn(JSON, 'parse');
    toJsonSafe(fixture());
    expect(stringify).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
  });
});
