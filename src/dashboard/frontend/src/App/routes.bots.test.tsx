/**
 * PAN-6218 (WI-9, FR-1) — /bots is the Bots tab, and AppRoutes renders BotsPage.
 */
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { getTabFromPath, TAB_PATHS } from './routes';
import { AppRoutes } from './AppRoutes';

vi.mock('../components/bots/BotsPage', () => ({
  BotsPage: () => <div data-testid="bots-page-stub" />,
}));
vi.mock('./BackendConnectionBoundary', () => ({
  BackendConnectionBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('the /bots route', () => {
  it('maps /bots to the bots tab and back', () => {
    window.history.replaceState(null, '', '/bots');
    expect(getTabFromPath()).toBe('bots');
    expect(TAB_PATHS.bots).toBe('/bots');
  });

  it('renders BotsPage for the bots tab', async () => {
    render(<AppRoutes {...({ activeTab: 'bots' } as unknown as Parameters<typeof AppRoutes>[0])} />);
    expect(await screen.findByTestId('bots-page-stub')).toBeTruthy();
  });
});
