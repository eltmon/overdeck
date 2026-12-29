import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ fetchOutsideFolders: vi.fn(), removeOutsideFolder: vi.fn() }));
vi.mock('../../../explorer/outside/outsideFiles', () => calls);

import { OutsideFoldersPanel } from '../OutsideFoldersPanel';

const day = new Date(2026, 11, 24).getTime();

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><OutsideFoldersPanel /></QueryClientProvider>);
}

beforeEach(() => {
  calls.fetchOutsideFolders.mockReset();
  calls.removeOutsideFolder.mockReset();
});

describe('OutsideFoldersPanel', () => {
  it('lists each folder with its date, and shows what the server returned after Remove', async () => {
    calls.fetchOutsideFolders.mockResolvedValue([{ path: '/data/a', allowedAt: day }, { path: '/data/b', allowedAt: day }]);
    calls.removeOutsideFolder.mockResolvedValue([{ path: '/data/b', allowedAt: day }]);
    show();
    expect(screen.getByRole('heading', { name: 'Folders outside your projects' })).toBeInTheDocument();
    expect(await screen.findByText('/data/a')).toBeInTheDocument();
    expect(screen.getAllByText(`Allowed ${new Date(day).toLocaleDateString()}`)).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Remove /data/a' }));
    await waitFor(() => expect(screen.queryByText('/data/a')).toBeNull());
    expect(calls.removeOutsideFolder.mock.calls[0]?.[0]).toBe('/data/a');
    expect(screen.getByText('/data/b')).toBeInTheDocument();
  });

  it('says that no folder is allowed', async () => {
    calls.fetchOutsideFolders.mockResolvedValue([]);
    show();
    expect(await screen.findByText('No folder is allowed.')).toBeInTheDocument();
  });

  it('keeps the row and shows why when the server refuses', async () => {
    calls.fetchOutsideFolders.mockResolvedValue([{ path: '/data/a', allowedAt: day }]);
    calls.removeOutsideFolder.mockRejectedValue(new Error('Only a person can do this'));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove /data/a' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Only a person can do this');
    expect(screen.getByText('/data/a')).toBeInTheDocument();
  });
});
