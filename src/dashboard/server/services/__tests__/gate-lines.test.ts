import { expect, it } from 'vitest';

import { gateLinesOf, type GateLine, withGateLine, withoutGateLine } from '../gate-lines.js';

const line = (writer: string, at: number, text = 'waits'): GateLine => ({ writer, text, at });

it('keeps one line per writer and the newest five', () => {
  let lines: readonly GateLine[] | undefined;
  for (const [at, writer] of ['a', 'b', 'c', 'd', 'e', 'f'].entries()) lines = withGateLine(lines, line(writer, at));
  expect(lines?.map(({ writer }) => writer)).toEqual(['b', 'c', 'd', 'e', 'f']);

  lines = withGateLine(lines, line('c', 9, 'approved'));
  expect(lines.map(({ writer }) => writer)).toEqual(['b', 'd', 'e', 'f', 'c']);
  expect(lines.at(-1)).toEqual({ writer: 'c', text: 'approved', at: 9 });
  expect(withoutGateLine(lines, 'c').map(({ writer }) => writer)).toEqual(['b', 'd', 'e', 'f']);
  expect(withoutGateLine(undefined, 'c')).toEqual([]);
});

it('leaves out what is not a line', () => {
  const good = line('a', 1);
  expect(gateLinesOf([good, null, 'x', { writer: 'b' }, { ...good, writer: '' }, { ...good, text: 5 }, { ...good, at: Number.NaN }])).toEqual([good]);
  expect(gateLinesOf([{ ...good, extra: 'x' }])).toEqual([good]);
  expect(gateLinesOf(undefined)).toEqual([]);
  expect(gateLinesOf({ 0: good })).toEqual([]);
  expect(gateLinesOf(Array.from({ length: 9 }, (_, at) => line(`w${at}`, at)))).toHaveLength(5);
});
