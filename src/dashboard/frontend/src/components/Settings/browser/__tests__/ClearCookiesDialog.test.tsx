import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DialogProvider } from '../../../DialogProvider';
import { ClearCookiesDialog } from '../ClearCookiesDialog';
import { CookiesPanel } from '../CookiesPanel';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

// PAN-6044 WI-18: clearing a profile's cookies from Settings → Browser (§5.15).

const posts: Array<{ url: string; body: unknown }> = [];

function mockFetch(removed: number) {
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    // PAN-6045: the panel also reads the import sources and settings; only writes are recorded.
    if ((init?.method ?? 'GET') === 'GET') return new Response(JSON.stringify({}), { status: 200 });
    posts.push({ url: input.toString(), body: init?.body ? JSON.parse(init.body as string) : undefined });
    return new Response(JSON.stringify({ removed, reloadedTabs: 0 }), { status: 200 });
  }) as unknown as typeof fetch;
}

function renderWith(node: React.ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <DialogProvider>{node}</DialogProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  posts.length = 0;
  toast.success.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ClearCookiesDialog (PAN-6044)', () => {
  it('shows the title and the three bullets with the profile name', () => {
    mockFetch(0);
    renderWith(<ClearCookiesDialog profile={{ id: 'p-1', name: 'ACME staging' }} onClose={vi.fn()} />);
    expect(screen.getByText('Clear all cookies in ACME staging?')).toBeInTheDocument();
    expect(screen.getByText("Every tab that uses ACME staging is signed out of every site, agents' tabs included.")).toBeInTheDocument();
    expect(screen.getByText('Saved passwords, history and site settings stay.')).toBeInTheDocument();
    expect(screen.getByText('This cannot be undone. Import cookies again to sign back in.')).toBeInTheDocument();
  });

  it("confirming posts scope 'all' and shows the toast with the count", async () => {
    mockFetch(37);
    const onClose = vi.fn();
    renderWith(<ClearCookiesDialog profile={{ id: 'p-1', name: 'ACME staging' }} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear cookies' }));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/browser/profiles/p-1/clear-cookies', body: { scope: 'all' } }]));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Cleared 37 cookies from ACME staging'));
    expect(onClose).toHaveBeenCalled();
  });

  it('stays closed without a profile', () => {
    renderWith(<ClearCookiesDialog profile={null} onClose={vi.fn()} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('CookiesPanel (PAN-6044)', () => {
  it("'Clear cookies…' opens the dialog for Default", async () => {
    mockFetch(5);
    renderWith(<CookiesPanel />);
    expect(screen.getByText('Signs the Default profile out of every site.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear cookies…' }));
    expect(await screen.findByText('Clear all cookies in Default?')).toBeInTheDocument();
  });

  it("'Clear Google cookies…' confirms, then posts scope 'google'", async () => {
    mockFetch(2);
    renderWith(<CookiesPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear Google cookies…' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText("Clear Google cookies in Default? Google and YouTube sign-ins on Google's own pages end.")).toBeInTheDocument();
    expect(posts).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear Google cookies' }));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/browser/profiles/default/clear-cookies', body: { scope: 'google' } }]));
  });
});
