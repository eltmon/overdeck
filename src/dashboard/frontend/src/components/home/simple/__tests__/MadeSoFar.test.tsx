/** PAN-8320: the list of what was made: the line and the button of each tile, its picture, and where it is kept. */
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MadeThing } from '@overdeck/contracts';
import { MadeSoFar } from '../MadeSoFar';

const NOW = new Date(2027, 0, 10, 12).getTime();
const GAME: MadeThing = {
  conversation: 'conv-1', name: 'Space game', kind: 'game', startedAt: new Date(2027, 0, 9, 12).toISOString(),
  hasPage: true, working: false, needsTerminal: false, picture: 'v1', pictureComes: false,
};
let waits: unknown[];

const list = (things: MadeThing[], here = true) => <MadeSoFar made={{ things, here }} now={NOW} />;
function show(things: MadeThing[], here = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (ui: React.ReactNode) => <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
  const { rerender } = render(wrap(list(things, here)));
  return (next: MadeThing[]) => rerender(wrap(list(next, here)));
}
const picture = () => document.querySelector('img');

beforeEach(() => {
  waits = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/conversations/pending-input') return Response.json(waits);
    throw new Error(`Unexpected request: ${String(input)}`);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('a tile', () => {
  it.each<[string, Partial<MadeThing>, string]>([
    ['a game', {}, 'Space game Made yesterday Play'],
    ['a page', { kind: 'page' }, 'Space game Made yesterday Open'],
    ['something else', { kind: 'unknown' }, 'Space game Made yesterday Open'],
    ['a first turn', { hasPage: false, working: true, picture: null }, 'Space game Making your game…'],
    ['a change', { working: true }, 'Space game Changing it…'],
    ['a turn without a page', { hasPage: false, picture: null }, 'Space game Started yesterday Open'],
    ['a question of the program', { needsTerminal: true, working: true }, 'Space game It has a question for you Answer'],
  ])('is one link that says how %s stands', (_name, fields, line) => {
    show([{ ...GAME, ...fields }]);
    expect(screen.getByRole('link', { name: line })).toHaveAttribute('href', '/conv/conv-1');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says that the AI asks something, also while its turn runs', async () => {
    waits = [{ name: 'conv-1', pendingAskUserQuestion: { toolUseId: 't', questions: [{ question: 'Which color?', header: 'Color', options: [] }], askedAt: '2027-01-10T09:00:00.000Z' } }];
    show([{ ...GAME, working: true }]);
    expect(await screen.findByRole('link', { name: 'Space game It has a question for you Answer' })).toBeVisible();
    expect(screen.queryByText(/waits for you/)).toBeNull();
  });

  it('shows the picture of this version, and the name where none is', () => {
    const update = show([GAME]);
    expect(picture()).toHaveAttribute('src', '/api/conversations/conv-1/result/picture?v=v1');
    expect(picture()).toHaveAttribute('alt', '');
    update([{ ...GAME, picture: null }]);
    expect(picture()).toBeNull();
    expect(screen.getAllByText('Space game')).toHaveLength(2);
  });

  it('shows the name when the picture does not load, and tries the next version', () => {
    const update = show([GAME]);
    fireEvent.error(picture()!);
    expect(picture()).toBeNull();
    expect(screen.getAllByText('Space game')).toHaveLength(2);
    update([{ ...GAME, picture: 'v2' }]);
    expect(picture()).toHaveAttribute('src', '/api/conversations/conv-1/result/picture?v=v2');
  });
});

describe('the list', () => {
  const things = (count: number) => Array.from({ length: count }, (_, index) => ({ ...GAME, conversation: `conv-${index}`, name: `Game ${index}` }));

  it('shows six, and all after "Show more"', () => {
    show(things(7));
    expect(screen.getByRole('heading', { name: 'Made so far' })).toBeVisible();
    expect(screen.getAllByRole('link')).toHaveLength(6);
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(screen.getAllByRole('link')).toHaveLength(7);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('has no "Show more" for six', () => {
    show(things(6));
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([[true, 'Kept on this computer'], [false, 'Kept on the computer that Overdeck runs on']])('looked at from here: %s', (here, line) => {
    show([GAME], here);
    expect(screen.getByText(line)).toBeVisible();
  });
});
