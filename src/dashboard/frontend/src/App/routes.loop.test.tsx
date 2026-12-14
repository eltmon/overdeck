/**
 * PAN-6143 (WI-9, FR-1, FR-22) — /loop is the Loop tab, and AppRoutes renders
 * LoopPage behind the bootstrap gate.
 */
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getTabFromPath, TAB_PATHS } from './routes';
import { AppRoutes } from './AppRoutes';

let bootstrapped = true;
vi.mock('../components/loop/LoopPage', () => ({
  LoopPage: ({ keyboardShortcutsDisabled }: { keyboardShortcutsDisabled?: boolean }) => (
    <div data-testid="loop-page-stub" data-disabled={String(keyboardShortcutsDisabled)} />
  ),
}));
vi.mock('../components/BootstrapGate', () => ({
  BootstrapGate: ({ fallback, children }: { fallback: ReactNode; children: ReactNode }) => <>{bootstrapped ? children : fallback}</>,
}));
vi.mock('../components/skeletons/PipelineSkeleton', () => ({ PipelineSkeleton: () => <div data-testid="pipeline-skeleton" /> }));
vi.mock('../lib/selectors/needsYou', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/selectors/needsYou')>()),
  useNeedsYouItems: () => [],
}));
vi.mock('./BackendConnectionBoundary', () => ({
  BackendConnectionBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

afterEach(() => {
  window.history.replaceState(null, '', '/');
  bootstrapped = true;
});

function renderRoutes(keyboardShortcutsDisabled = false, activeTab = 'loop') {
  // PAN-6510: the loop tab renders inside WorkView, whose header reads two queries.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AppRoutes {...({ activeTab, keyboardShortcutsDisabled } as unknown as Parameters<typeof AppRoutes>[0])} />
    </QueryClientProvider>,
  );
}

describe('the /loop route', () => {
  it('maps /loop to the loop tab and back', () => {
    window.history.replaceState(null, '', '/loop');
    expect(getTabFromPath()).toBe('loop');
    window.history.replaceState(null, '', '/work/loop');
    expect(getTabFromPath()).toBe('loop');
    expect(TAB_PATHS.loop).toBe('/work/loop');
  });

  it('renders LoopPage for the loop tab and passes keyboardShortcutsDisabled', async () => {
    renderRoutes(true);
    expect((await screen.findByTestId('loop-page-stub')).dataset.disabled).toBe('true');
  });

  it.each(['kanban', 'pipeline', 'loop', 'metrics'])('mounts the Work page for the %s tab (PAN-6510)', async (tab) => {
    const { container } = renderRoutes(false, tab);
    await screen.findByTestId('work-header');
    expect(container.querySelectorAll('[data-component="work-view"]')).toHaveLength(1);
  });

  it('shows the pipeline skeleton until the first snapshot arrives', () => {
    bootstrapped = false;
    renderRoutes();
    expect(screen.getByTestId('pipeline-skeleton')).toBeTruthy();
    expect(screen.queryByTestId('loop-page-stub')).toBeNull();
  });
});
