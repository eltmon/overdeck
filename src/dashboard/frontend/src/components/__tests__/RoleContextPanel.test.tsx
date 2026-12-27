import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RoleContextPanel } from '../RoleContextPanel';

// PAN-7459: the five-week context tables in Work → Analytics.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const weeks = (firsts: Array<number | null>, averages: Array<number | null>) =>
  firsts.map((medianFirst, i) => ({ start: i, sessions: medianFirst === null ? 0 : 3, requests: 1_200, medianFirst, averageContext: averages[i]! }));
const NO_ADVISOR = [0, 1, 2, 3, 4].map((start) => ({ start, calls: 0, tokens: 0, cost: 0 }));

function show(body: unknown, status = 200) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(body, { status })));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><RoleContextPanel /></QueryClientProvider>,
  );
}
const cells = (row: HTMLElement) => within(row).getAllByRole('cell').map((cell) => cell.textContent);

describe('RoleContextPanel', () => {
  it('shows both tables with five weeks and the change against the oldest week with a value', async () => {
    show({
      generatedAt: 'x',
      roles: [
        { role: 'work', weeks: weeks([null, 40_000, 41_000, 42_000, 44_000], [100_000, 100_000, 100_000, 100_000, 109_000]) },
        { role: 'plan', weeks: weeks([50_000, null, null, null, null], [90_000, null, null, null, 45_000]) },
      ],
      advisor: NO_ADVISOR,
    });
    const first = await screen.findByRole('table', { name: 'First request (median)' });
    expect(within(first).getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'Role', '4 weeks ago', '3 weeks ago', '2 weeks ago', 'Last week', 'This week', 'Change',
    ]);
    const work = screen.getByTestId('role-context-first-work');
    expect(cells(work)).toEqual(['—', '40.0K', '41.0K', '42.0K', '44.0K', '+10%']);
    expect(within(work).getByText('+10%').className).toContain('text-warning-foreground');
    expect(cells(screen.getByTestId('role-context-first-plan')).at(-1)).toBe('—');

    const average = screen.getByTestId('role-context-average-work');
    expect(screen.getByRole('table', { name: 'Context (average)' }).contains(average)).toBe(true);
    expect(within(average).getByText('+9%').className).not.toContain('text-warning-foreground');
    expect(cells(screen.getByTestId('role-context-average-plan')).at(-1)).toBe('-50%');
    expect(screen.queryByTestId('role-context-advisor')).toBeNull();
  });

  it('shows the advisor calls of this week in one line', async () => {
    show({ generatedAt: 'x', roles: [], advisor: [...NO_ADVISOR.slice(0, 4), { start: 4, calls: 12, tokens: 1_800_000, cost: 17.5 }] });
    const line = await screen.findByTestId('role-context-advisor');
    expect(line.textContent).toContain('Advisor calls this week: 12 · 1.8M · ');
    expect(line.textContent).toContain('17.50');
  });

  it('says when nothing is recorded yet, and when the numbers cannot be read', async () => {
    show({ generatedAt: 'x', roles: [], advisor: NO_ADVISOR });
    expect(await screen.findByText('No requests with a recorded context yet.')).toBeTruthy();
    cleanup();
    show({ error: 'x' }, 500);
    expect(await screen.findByText('The context numbers could not be read. Try again later.')).toBeTruthy();
  });
});
