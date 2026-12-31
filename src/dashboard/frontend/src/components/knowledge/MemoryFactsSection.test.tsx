/** PAN-7923 WI-5: the memory facts on the Knowledge page, with links to their evidence. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { MemoryFactsResponse, MemoryFactView } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryFactsSection } from './MemoryFactsSection';

const FILE = { ref: 'repo:x', label: 'src/x.ts:1-2 at 89643b3', url: 'https://github.com/acme/app/blob/abc/src/x.ts#L1-L2', path: null, state: 'same' } as const;
const ISSUE = { ref: 'issue:PAN-1', label: 'PAN-1', url: null, path: '/issues/PAN-1', state: 'unknown' } as const;
const OTHER = { ref: 'ticket:42', label: 'ticket:42', url: null, path: null, state: 'unknown' } as const;

function fact(id: string, citations: MemoryFactView['citations'] = []): MemoryFactView {
  return { id, type: 'project', description: `About ${id}.`, citations };
}

function renderSection(stores: MemoryFactsResponse['stores'], projectKey: string | null = 'over deck', botFacts?: MemoryFactsResponse['botFacts']) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ stores, botFacts })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryFactsSection projectKey={projectKey} /></QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

describe('MemoryFactsSection', () => {
  it('groups the facts by store and links their evidence', async () => {
    renderSection([
      { scope: 'project', facts: [fact('cited', [FILE, ISSUE, OTHER])] },
      { scope: 'user', facts: [fact('mine')] },
      { scope: 'machine', facts: [] },
    ]);
    const project = await screen.findByRole('group', { name: 'This project' });
    expect(fetch).toHaveBeenCalledWith('/api/memory/facts?project=over%20deck', expect.anything());
    expect(screen.getByRole('heading', { name: 'Memory facts' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'This machine' })).not.toBeInTheDocument();

    const file = within(project).getByRole('link', { name: FILE.label });
    expect(file).toHaveAttribute('href', FILE.url);
    expect(file).toHaveAttribute('target', '_blank');
    expect(file).toHaveAttribute('rel', 'noreferrer');
    expect(within(project).getByText('ticket:42').closest('a')).toBeNull();
    expect(screen.queryByText('May be out of date')).not.toBeInTheDocument();

    fireEvent.click(within(project).getByRole('link', { name: 'PAN-1' }));
    expect(window.location.pathname).toBe('/issues/PAN-1');

    const operator = screen.getByRole('group', { name: 'Operator' });
    expect(within(operator).getByText('About mine.')).toBeInTheDocument();
    expect(within(operator).queryByRole('list', { name: /Evidence/ })).not.toBeInTheDocument();
  });

  it('shows what bots share about the project, also when that is all there is (PAN-8189)', async () => {
    renderSection([{ scope: 'project', facts: [] }], 'overdeck', [{ id: 'mbn_1', botId: 'mb_1', botName: 'Ops', text: 'Releases go out on Friday' }]);
    const group = await screen.findByRole('group', { name: 'Shared by bots' });
    expect(within(group).getByText('Releases go out on Friday')).toBeInTheDocument();
    expect(within(group).getByText(/^Ops tells this/)).toBeInTheDocument();
    expect(screen.queryByText('No memory facts yet.')).not.toBeInTheDocument();
  });

  it.each(['changed', 'gone'] as const)('says that a fact with %s evidence may be out of date', async (state) => {
    renderSection([{ scope: 'project', facts: [fact('a', [{ ...FILE, state }]), fact('b', [FILE])] }]);
    expect(await screen.findAllByText('May be out of date')).toHaveLength(1);
  });

  it('asks without a project when there is none, and says how to add the first fact', async () => {
    renderSection([], null);
    expect(await screen.findByText('No memory facts yet.')).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith('/api/memory/facts', expect.anything());
  });
});
