import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BacklogProjectPicker } from '../BacklogProjectPicker';

function renderPicker(value: string | null, onChange = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <BacklogProjectPicker value={value} onChange={onChange} />
    </QueryClientProvider>,
  );
  return onChange;
}

describe('BacklogProjectPicker (PAN-1999)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  function stubProjects() {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json([
      { key: 'overdeck', name: 'Overdeck', path: '/p/od' },
      { key: 'mind-your-now', name: 'Mind Your Now', path: '/p/myn' },
    ])));
  }

  it('lists one option per registered project', async () => {
    stubProjects();
    renderPicker('overdeck');

    expect(await screen.findByRole('option', { name: 'Mind Your Now' })).toBeInTheDocument();
    expect(screen.getAllByRole('option').map((option) => option.getAttribute('value'))).toEqual(['overdeck', 'mind-your-now']);
  });

  it('calls onChange with the chosen key and writes ?project= while keeping other params', async () => {
    stubProjects();
    window.history.replaceState(null, '', '/backlog?view=list');
    const onChange = renderPicker('overdeck');
    await screen.findByRole('option', { name: 'Mind Your Now' });

    fireEvent.change(screen.getByRole('combobox', { name: 'Project' }), { target: { value: 'mind-your-now' } });

    expect(onChange).toHaveBeenCalledWith('mind-your-now');
    const params = new URLSearchParams(window.location.search);
    expect(params.get('project')).toBe('mind-your-now');
    expect(params.get('view')).toBe('list');
  });
});
