import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

// PAN-6327: the Overview's Workspace section shows this panel bare, labelled "Preview".

vi.mock('./ZoneCOverviewTabs/queries', () => ({
  useWorkspaceQuery: () => ({
    data: {
      exists: true,
      issueId: 'PAN-1',
      path: '/tmp/pan-1',
      frontendUrl: 'https://feature-pan-1.overdeck.localhost',
      apiUrl: 'https://api-feature-pan-1.overdeck.localhost',
    },
  }),
}));
vi.mock('./UatStackStatus', () => ({
  UatStackStatus: () => <div data-testid="mock-stack-status" />,
  getUatStackSummary: () => ({ state: 'healthy' }),
}));
vi.mock('./ProjectTree/uat-action-handlers', () => ({ createUatActionHandler: () => async () => {} }));

import { UatEnvironmentPanel } from './UatEnvironmentPanel';

function renderPanel(props: { bare?: boolean } = {}) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <UatEnvironmentPanel issueId="PAN-1" {...props} />
    </QueryClientProvider>,
  );
}

describe('UatEnvironmentPanel', () => {
  it('bare renders the Preview label without a card', () => {
    renderPanel({ bare: true });
    const panel = screen.getByTestId('uat-environment-panel');
    expect(panel).toHaveAttribute('data-section', 'uat-environment');
    expect(panel).not.toHaveClass('bg-card');
    expect(panel).not.toHaveClass('border');
    expect(screen.getByText('Preview')).toBeInTheDocument();
    expect(screen.queryByText('UAT environment')).toBeNull();
    expect(screen.getByText('feature-pan-1.overdeck.localhost')).toBeInTheDocument();
  });

  it('default renders the UAT environment label', () => {
    renderPanel();
    const panel = screen.getByTestId('uat-environment-panel');
    expect(panel).toHaveClass('rounded-[var(--radius)]', 'border', 'border-border', 'bg-card', 'p-[14px]');
    expect(screen.getByText('UAT environment')).toBeInTheDocument();
    expect(screen.queryByText('Preview')).toBeNull();
  });
});
