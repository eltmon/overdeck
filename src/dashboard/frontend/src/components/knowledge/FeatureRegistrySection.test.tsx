/** PAN-6033 WI-7 — the Feature registry moved from Advanced Home to the Knowledge page. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FeatureRegistryEntry } from '@overdeck/contracts';
import { FeatureRegistrySection } from './FeatureRegistrySection';

function makeEntry(overrides: Partial<FeatureRegistryEntry> = {}): FeatureRegistryEntry {
  return {
    featureId: 'feature-1',
    featureName: 'context-distribution',
    description: null,
    owningWorkspaceId: 'feature-pan-1204',
    owningIssueId: 'PAN-1204',
    owningAgentId: 'agent-pan-1204',
    status: 'active',
    createdAt: '2026-05-25T00:00:00.000Z',
    updatedAt: '2026-05-25T00:00:00.000Z',
    tags: ['briefing', 'memory'],
    ...overrides,
  };
}

function renderSection() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <FeatureRegistrySection />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('FeatureRegistrySection', () => {
  it('renders registry rows from the dashboard API', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ entries: [makeEntry()] })));
    renderSection();
    expect(await screen.findByText('context-distribution')).toBeInTheDocument();
    expect(screen.getByText('PAN-1204')).toBeInTheDocument();
    expect(screen.getByText('feature-pan-1204')).toBeInTheDocument();
    expect(screen.getByText('agent-pan-1204')).toBeInTheDocument();
    expect(screen.getByText('active')).toBeInTheDocument();
    expect(screen.getByText('briefing, memory')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Feature registry' })).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith('/api/registry/features');
  });

  it('points users to registry tagging when no features are registered', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ entries: [] })));
    renderSection();
    expect(await screen.findByText('No features are registered yet.')).toBeInTheDocument();
    expect(screen.getByText('pan registry tag <issueId> <feature>')).toBeInTheDocument();
    expect(screen.getByText(/Automatic classification will populate future entries/)).toBeInTheDocument();
  });

  it('shows the load-error text when the request fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 500 })));
    renderSection();
    expect(await screen.findByText('Feature registry could not be loaded. The rest of the page is still available.')).toBeInTheDocument();
  });
});
