/** PAN-6979 W4: /workspace/:id opens the ticket page for a ticket workspace, and today's view behind "Terminal and plan". */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./TicketWorkspacePage', () => ({
  TicketWorkspacePage: ({ workspace, onBack, headerActions, gather }: { workspace: { issueId: string }; onBack: () => void; headerActions: React.ReactNode; gather?: boolean }) => (
    <div data-testid="stub-ticket-page" data-gather={String(gather)}>
      {workspace.issueId}
      <button type="button" onClick={onBack}>Workspaces</button>
      {headerActions}
    </div>
  ),
}));
vi.mock('./WorkspaceView', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./WorkspaceView')>()),
  WorkspaceView: ({ onBack }: { onBack: () => void }) => <button type="button" data-testid="stub-workspace-view" onClick={onBack}>Back</button>,
}));

import { WorkspaceRoute } from './WorkspaceRoute';

const ISSUE = { id: 'ws-1', projectId: 'api', kind: 'issue', name: 'feature-abc-123', path: '/w', issueId: 'ABC-123', layoutConfig: null, title: null, isFavorite: false };
const SCRATCH = { ...ISSUE, id: 'ws-2', kind: 'scratch', issueId: null };

let onBack: ReturnType<typeof vi.fn>;
let onOpenAllWorkspaces: ReturnType<typeof vi.fn>;

function renderRoute(workspaceId: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WorkspaceRoute workspaceId={workspaceId} onBack={onBack} onOpenAllWorkspaces={onOpenAllWorkspaces} />
    </QueryClientProvider>,
  );
  return client;
}

beforeEach(() => {
  onBack = vi.fn();
  onOpenAllWorkspaces = vi.fn();
  window.history.replaceState(null, '', '/workspace/ws-1');
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => Response.json(String(input).endsWith('/ws-1') ? ISSUE : SCRATCH)));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('WorkspaceRoute by ticket key (PAN-7144)', () => {
  it.each([['with its workspace', 'ABC-123', true], ['with no workspace yet', 'JIRA-9', false]])('opens the ticket page %s, ready to gather', async (_name, key, hasTools) => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => Response.json(String(input) === '/api/workspace-registry' ? { workspaces: [ISSUE] } : ISSUE)));
    renderRoute(`ticket:${key}`);
    const page = await screen.findByTestId('stub-ticket-page');
    expect(page).toHaveTextContent(key);
    expect(page).toHaveAttribute('data-gather', 'true');
    expect(screen.queryByTestId('ticket-workspace-tools') !== null).toBe(hasTools);
  });

  it('keeps the page it opened with when gathering creates the workspace row', async () => {
    let workspaces: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => Response.json(String(input) === '/api/workspace-registry' ? { workspaces } : ISSUE)));
    const client = renderRoute('ticket:ABC-123');
    const page = await screen.findByTestId('stub-ticket-page');
    workspaces = [ISSUE];
    await act(() => client.refetchQueries({ queryKey: ['workspace-registry'] }));
    expect(screen.getByTestId('stub-ticket-page')).toBe(page);
  });

  it('does not open the gather panel again after Terminal and plan', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => Response.json(String(input) === '/api/workspace-registry' ? { workspaces: [ISSUE] } : ISSUE)));
    renderRoute('ticket:ABC-123');
    fireEvent.click(await screen.findByTestId('ticket-workspace-tools'));
    fireEvent.click(await screen.findByTestId('stub-workspace-view'));
    expect(await screen.findByTestId('stub-ticket-page')).toHaveAttribute('data-gather', 'false');
  });
});

describe('WorkspaceRoute (PAN-6979)', () => {
  it('opens a ticket workspace on the ticket page, whose back link opens All workspaces', async () => {
    renderRoute('ws-1');
    expect(await screen.findByTestId('stub-ticket-page')).toHaveTextContent('ABC-123');
    fireEvent.click(screen.getByText('Workspaces'));
    expect(onOpenAllWorkspaces).toHaveBeenCalled();
  });

  it('opens the terminal-and-plan view at ?view=tools, and its Back returns to the ticket page', async () => {
    renderRoute('ws-1');
    fireEvent.click(await screen.findByTestId('ticket-workspace-tools'));
    expect(window.location.search).toBe('?view=tools');
    fireEvent.click(screen.getByTestId('stub-workspace-view'));
    expect(await screen.findByTestId('stub-ticket-page')).toBeInTheDocument();
    expect(window.location.search).toBe('');
    expect(onBack).not.toHaveBeenCalled();
  });

  it('opens any other workspace in the workspace view', async () => {
    renderRoute('ws-2');
    fireEvent.click(await screen.findByTestId('stub-workspace-view'));
    expect(onBack).toHaveBeenCalled();
  });
});
