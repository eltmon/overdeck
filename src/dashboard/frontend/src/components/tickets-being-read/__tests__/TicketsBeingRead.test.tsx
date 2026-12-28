import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { TicketsBeingRead as Reading } from '@overdeck/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { useDashboardStore } from '../../../lib/store';
import { NoTickets, TicketsBeingRead } from '../TicketsBeingRead';
import { ticketsBeingReadWords } from '../useTicketsBeingRead';

const big: Reading = { repository: 'acme/shop', prefix: 'SHOP', projectKeys: ['shop'], read: 1_684, total: 3_000 };
const small: Reading = { repository: 'acme/web', prefix: 'WEB', projectKeys: ['web', 'site'], read: 300, total: 450 };
const waiting = (name: string): Reading => ({ repository: `acme/${name}`, prefix: name.toUpperCase(), projectKeys: [name], read: 0, total: null });

function show(ui: ReactNode, reading: Reading[]) {
  useDashboardStore.setState({ ticketsBeingRead: reading });
  return render(<>{ui}</>);
}
afterEach(() => { useDashboardStore.setState({ ticketsBeingRead: [] }); });

describe('the words for lists that are not read to their end (PAN-7690)', () => {
  it.each([
    ['one list', [big], '1,684 of 3,000 tickets read'], ['two lists', [big, small], '1,984 of 3,450 tickets read'],
    ['a total that GitHub did not say', [{ ...big, total: null }], '1,684 tickets read, more are coming'],
    ['one that was not begun', [waiting('api')], 'Tickets not read yet'], ['two that were not begun', [waiting('api'), waiting('docs')], 'api and docs not read yet'],
    ['one begun and three not', [big, waiting('api'), waiting('docs'), waiting('app')], '1,684 of 3,000 tickets read · 3 projects not read yet'],
    ['everything read', [], null],
  ])('%s', (_what, reading, words) => { expect(ticketsBeingReadWords(reading)).toBe(words); });
});

describe('TicketsBeingRead', () => {
  it('speaks of its own project alone, by key or by prefix, and of all without one', () => {
    show(<><TicketsBeingRead projectKey="shop" /><TicketsBeingRead prefix="web" /><TicketsBeingRead /></>, [big, small]);
    expect(screen.getAllByTestId('tickets-being-read').map((line) => line.textContent)).toEqual(['1,684 of 3,000 tickets read', '300 of 450 tickets read', '1,984 of 3,450 tickets read']);
  });

  it('says nothing where everything is read', () => {
    show(<><TicketsBeingRead projectKey="done" /><TicketsBeingRead prefix="DONE" /></>, [big]);
    expect(screen.queryByTestId('tickets-being-read')).toBeNull();
  });

  it('an empty list says that there are none only when all are read', () => {
    const { container, unmount } = show(<NoTickets>No issues found</NoTickets>, [big]);
    expect(container.textContent).toBe('Nothing here yet. 1,684 of 3,000 tickets read.');
    unmount();
    expect(show(<NoTickets prefix="DONE">No issues found</NoTickets>, [big]).container.textContent).toBe('No issues found');
  });
});
