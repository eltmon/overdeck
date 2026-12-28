import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ALL_PROJECTS_KEY } from '../../CommandDeck/projectsData';
import { OrderBookProjectPicker } from '../OrderBookProjectPicker';

function open(count: number, props: Partial<Parameters<typeof OrderBookProjectPicker>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['registered-projects'], Array.from({ length: count }, (_, index) => ({ key: `p${index}`, name: `Project ${index}`, path: `/p/${index}` })));
  client.setQueryData(['command-deck-projects'], []);
  client.setQueryData(['project-personal'], { stars: [`p${count - 1}`], lastUsed: {}, open: [] });
  const onChange = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <OrderBookProjectPicker label="Order book project" placeholder="Choose a project" value={null} onChange={onChange} {...props} />
    </QueryClientProvider>,
  );
  const button = screen.getByLabelText('Order book project');
  fireEvent.click(button);
  const menu = screen.getByRole('dialog', { name: 'Choose a project' });
  return { onChange, button, menu, rows: () => within(menu).getAllByRole('menuitem') };
}

// The rows also ask which machines hold a project and which agents work in it.
beforeEach(() => { vi.stubGlobal('fetch', vi.fn(async () => Response.json([]))); });

describe('OrderBookProjectPicker', () => {
  it('offers All projects first', () => {
    const { rows, onChange, button } = open(3, { allowAll: true, value: 'p1' });

    expect(button).toHaveTextContent('Project 1');
    expect(rows()).toHaveLength(4);
    expect(rows()[0]).toHaveTextContent('All projects');
    // The starred project comes first, as in the project switcher (PAN-7679).
    expect(rows()[1]).toHaveTextContent('Project 2');
    fireEvent.click(rows()[0]!);
    expect(onChange).toHaveBeenCalledWith(ALL_PROJECTS_KEY);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('finds a project by typing among 300', () => {
    const { menu, rows, onChange } = open(300, { allowAll: true, value: ALL_PROJECTS_KEY });
    // All projects, the star and the first 12 of the others.
    expect(rows()).toHaveLength(14);
    expect(within(menu).getByText('287 more')).toBeInTheDocument();

    fireEvent.change(within(menu).getByLabelText('Search projects'), { target: { value: 'ject 29' } });

    expect(rows().slice(1).map((row) => /Project \d+/.exec(row.textContent ?? '')?.[0])).toEqual(
      ['Project 299', 'Project 129', 'Project 229', 'Project 29', ...Array.from({ length: 9 }, (_, index) => `Project 29${index}`)],
    );
    fireEvent.click(rows()[1]!);
    expect(onChange).toHaveBeenCalledWith('p299');
  });

  it('leaves out All projects in the create form', () => {
    const { rows, button } = open(2);

    expect(button).toHaveTextContent('Choose a project');
    expect(rows().map((row) => /All projects|Project \d/.exec(row.textContent ?? '')?.[0])).toEqual(['Project 1', 'Project 0']);
  });
});
