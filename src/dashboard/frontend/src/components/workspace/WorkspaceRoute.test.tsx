/** PAN-8029: the address of an issue's workspace opens the issue; `?view=tools` and every other workspace open the workspace view. */
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./WorkspaceView', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./WorkspaceView')>()),
  WorkspaceView: ({ onBack }: { onBack: () => void }) => <button type="button" data-testid="stub-workspace-view" onClick={onBack}>Back</button>,
}));

import { WorkspaceRoute } from './WorkspaceRoute';

const ISSUE = { id: 'ws-1', projectId: 'api', kind: 'issue', name: 'feature-abc-123', path: '/w', issueId: 'ABC-123', layoutConfig: null, title: null, isFavorite: false };
const MAIN = { ...ISSUE, id: 'ws-2', kind: 'main', name: 'main', issueId: null };

const address = () => window.location.pathname + window.location.search;
let onBack: ReturnType<typeof vi.fn>;
let onPop: ReturnType<typeof vi.fn>;

function renderRoute(path: string, workspaceId: string) {
  window.history.replaceState(null, '', path);
  render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <WorkspaceRoute workspaceId={workspaceId} onBack={onBack} />
      </QueryClientProvider>
    </StrictMode>,
  );
}

beforeEach(() => {
  onBack = vi.fn();
  onPop = vi.fn();
  window.addEventListener('popstate', onPop);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => Response.json(String(input).endsWith('/ws-1') ? ISSUE : MAIN)));
});

afterEach(() => {
  cleanup();
  window.removeEventListener('popstate', onPop);
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('WorkspaceRoute (PAN-8029)', () => {
  it("replaces the address of an issue's workspace with the issue, once and without a history entry", async () => {
    const entries = window.history.length;
    renderRoute('/workspace/ws-1', 'ws-1');
    expect(screen.getByTestId('workspace-view-loading')).toBeInTheDocument();
    await waitFor(() => expect(address()).toBe('/issues/ABC-123?tab=repositories'));
    expect(window.history.length).toBe(entries);
    expect(onPop).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('stub-workspace-view')).toBeNull();
  });

  it('leaves the address alone when the operator went elsewhere before the read answered', async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => { answer = resolve; });
    vi.stubGlobal('fetch', vi.fn(async () => { await held; return Response.json(ISSUE); }));
    renderRoute('/workspace/ws-1', 'ws-1');
    window.history.replaceState(null, '', '/context');
    await act(async () => { answer(); await held; });
    // React Query tells the component in a later task; without the guard the address changes there.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(address()).toBe('/context');
    expect(onPop).not.toHaveBeenCalled();
  });

  it('keeps terminal and plan at ?view=tools, and its Back opens the issue', async () => {
    renderRoute('/workspace/ws-1?view=tools', 'ws-1');
    const view = await screen.findByTestId('stub-workspace-view');
    expect(address()).toBe('/workspace/ws-1?view=tools');
    const entries = window.history.length;
    fireEvent.click(view);
    expect(address()).toBe('/issues/ABC-123?tab=repositories');
    expect(window.history.length).toBe(entries + 1);
    expect(onBack).not.toHaveBeenCalled();
  });

  it('opens a workspace without an issue in the workspace view, whose Back leaves it', async () => {
    renderRoute('/workspace/ws-2', 'ws-2');
    fireEvent.click(await screen.findByTestId('stub-workspace-view'));
    expect(address()).toBe('/workspace/ws-2');
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
