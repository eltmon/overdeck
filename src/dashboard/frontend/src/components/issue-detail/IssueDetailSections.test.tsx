import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ResourcesFacet, WorkspaceSection } from './IssueDetailSections';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../PanOpenInPicker', () => ({ PanOpenInPicker: () => <span data-testid="open-in-picker" /> }));

function jsonResponse(body: unknown, ok = true) {
  return { ok, json: async () => body } as Response;
}

function renderWithQueryClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ResourcesFacet', () => {
  const workspace = { exists: true, path: '/tmp/x', containers: { api: { running: true } } };

  it('ResourcesFacet inline variant labels the list Containers', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(workspace)));
    const { container } = renderWithQueryClient(<ResourcesFacet issueId="PAN-1" variant="inline" />);
    await screen.findByText('Containers');
    const root = container.querySelector('[data-section="DrawerResourcesFacet"]');
    expect(root?.className).toBe('mt-[8px] border-t border-border pt-[8px]');
    expect(screen.getByTestId('drawer-resource-dot-api')).toBeTruthy();
    expect(screen.queryByText('Resources')).toBeNull();
  });

  it('ResourcesFacet rail variant keeps the Resources label and rail classes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(workspace)));
    const { container } = renderWithQueryClient(<ResourcesFacet issueId="PAN-1" />);
    await screen.findByText('Resources');
    const root = container.querySelector('[data-section="DrawerResourcesFacet"]');
    expect(root?.className).toBe('shrink-0 border-l border-border bg-card/70 px-[14px] py-[10px]');
  });
});

describe('WorkspaceSection', () => {
  const workspace = { exists: true, issueId: 'PAN-1', path: '/tmp/pan-1', git: { branch: 'feature/pan-1' } };

  it('WorkspaceSection bare renders no card and no label', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(workspace)));
    renderWithQueryClient(<WorkspaceSection issueId="PAN-1" bare />);
    const section = await screen.findByTestId('drawer-workspace-section');
    expect(section).not.toHaveClass('bg-card');
    expect(section).not.toHaveClass('border');
    expect(section).not.toHaveClass('rounded-[var(--radius)]');
    expect(screen.queryByText('Workspace')).toBeNull();
    expect(screen.getByText('/tmp/pan-1')).toBeTruthy();
    expect(screen.getByTestId('drawer-workspace-branch')).toHaveTextContent('feature/pan-1');
  });

  it('WorkspaceSection keeps its card and label by default', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(workspace)));
    renderWithQueryClient(<WorkspaceSection issueId="PAN-1" />);
    const section = await screen.findByTestId('drawer-workspace-section');
    expect(section).toHaveClass('rounded-[var(--radius)]', 'border', 'border-border', 'bg-card', 'p-[14px]');
    expect(screen.getByText('Workspace')).toBeTruthy();
  });
});
