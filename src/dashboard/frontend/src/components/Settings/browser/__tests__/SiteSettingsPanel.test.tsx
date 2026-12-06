import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SiteSettingsPanel } from '../SiteSettingsPanel';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

// PAN-6044 WI-19: Settings → Browser → Site settings (§5.15).

const PROFILES = {
  profiles: [
    { id: 'default', name: 'Default', kind: 'persistent', builtIn: true, source: null, owner: null, bindings: [], cookies: null, openTabs: 0, createdAt: null },
    { id: 'p-1', name: 'Staging', kind: 'persistent', builtIn: false, source: null, owner: null, bindings: [], cookies: null, openTabs: 0, createdAt: 't' },
  ],
  defaultProfileId: 'default', scope: 'shared', identity: 'standard', limits: { maxProfiles: 24, nameMaxLength: 48 },
};

const writes: Array<{ method: string; url: string; body: unknown }> = [];

function mockFetch(sites: Record<string, unknown>) {
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url === '/api/browser/profiles') return new Response(JSON.stringify(PROFILES), { status: 200 });
    if (method === 'GET' && url.startsWith('/api/browser/sites?profile=')) {
      const profileId = decodeURIComponent(url.split('=')[1]!);
      return new Response(JSON.stringify(sites[profileId] ?? { profileId, permissions: [], display: [], certificates: [] }), { status: 200 });
    }
    writes.push({ method, url, body: init?.body ? JSON.parse(init.body as string) : undefined });
    if (method === 'DELETE') return new Response(JSON.stringify({ reloadedTabs: 2 }), { status: 200 });
    return new Response(JSON.stringify({ profileId: 'p-1', permissions: [], display: [], certificates: [] }), { status: 200 });
  }) as unknown as typeof fetch;
}

function renderPanel() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <SiteSettingsPanel />
    </QueryClientProvider>,
  );
}

const STAGING = {
  profileId: 'p-1',
  permissions: [{ origin: 'https://meet.test', permission: 'microphone', decision: 'allow', updatedAt: 't' }],
  display: [{ site: 'localhost:6006', zoomPercent: 125, appearance: 'dark', updatedAt: 't' }],
  certificates: [{ id: 'c-1', origin: 'https://staging.internal:8443', error: 'ERR_CERT_AUTHORITY_INVALID', fingerprint256: 'ab', issuer: 'Internal CA', subject: 'staging', validTo: null, createdAt: 't' }],
};

beforeEach(() => {
  writes.length = 0;
  toast.success.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SiteSettingsPanel (PAN-6044)', () => {
  it('shows an empty line for each table with no rows', async () => {
    mockFetch({});
    renderPanel();
    expect(await screen.findByText('No site has asked for a permission yet.')).toBeInTheDocument();
    expect(screen.getByText('No site has its own zoom or appearance.')).toBeInTheDocument();
    expect(screen.getByText('No certificate is trusted in this profile.')).toBeInTheDocument();
  });

  it('a permission cell change writes that origin and permission for the selected profile', async () => {
    mockFetch({ 'p-1': STAGING });
    renderPanel();
    await screen.findByRole('option', { name: 'Staging' });
    fireEvent.change(screen.getByLabelText('Showing settings for'), { target: { value: 'p-1' } });
    const camera = await screen.findByLabelText('Camera for meet.test');
    expect(camera).toHaveValue('ask');
    expect(screen.getByLabelText('Microphone for meet.test')).toHaveValue('allow');
    fireEvent.change(camera, { target: { value: 'allow' } });
    await waitFor(() =>
      expect(writes).toContainEqual({
        method: 'PUT',
        url: '/api/browser/sites/permissions',
        body: { profileId: 'p-1', origin: 'https://meet.test', permission: 'camera', decision: 'allow' },
      }),
    );
  });

  it('Reset on a zoom row clears both values', async () => {
    mockFetch({ default: { ...STAGING, profileId: 'default' } });
    renderPanel();
    const table = await screen.findByTestId('browser-site-display');
    expect(within(table).getByText('125%')).toBeInTheDocument();
    fireEvent.click(within(table).getByRole('button', { name: 'Reset' }));
    await waitFor(() =>
      expect(writes).toContainEqual({
        method: 'PUT',
        url: '/api/browser/sites/display',
        body: { profileId: 'default', site: 'localhost:6006', zoomPercent: null, appearance: null },
      }),
    );
  });

  it('Forget deletes the certificate and toasts the reloaded tab count', async () => {
    mockFetch({ default: { ...STAGING, profileId: 'default' } });
    renderPanel();
    const table = await screen.findByTestId('browser-site-certificates');
    fireEvent.click(within(table).getByRole('button', { name: 'Forget' }));
    await waitFor(() => expect(writes).toContainEqual({ method: 'DELETE', url: '/api/browser/sites/certificates/c-1', body: undefined }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Forgot the certificate for staging.internal:8443; 2 open tabs reloaded.'),
    );
  });
});
