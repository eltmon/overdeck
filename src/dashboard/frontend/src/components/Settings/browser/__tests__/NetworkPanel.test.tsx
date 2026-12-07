import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NetworkPanel } from '../NetworkPanel';
import { BROWSER_SETTINGS_SUBSECTIONS } from '../subsections';

// PAN-6047 (WI-18b): Settings → Browser → Network.

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

const NETWORK = {
  portDiscovery: true,
  localhostLabels: false,
  linkedRouting: 'linked',
  linkedRoutingExceptions: [],
  remoteAgents: true,
  remoteAgentsExceptions: [],
  upstreamProxy: { url: '', bypass: '' },
  phoneTunnel: true,
};

const MACHINES = [
  { environmentId: 'env-home', label: 'workstation', thisMachine: true, state: 'online' },
  { environmentId: 'env-lap', label: 'laptop', thisMachine: false, state: 'online' },
  { environmentId: 'env-fly', label: 'fly-abc', thisMachine: false, state: 'offline' },
];

function renderPanel() {
  const writes: Array<Record<string, unknown>> = [];
  let settings: Record<string, unknown> = { defaultProfileId: 'default', network: NETWORK };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/fleet/machines') return new Response(JSON.stringify(MACHINES), { status: 200 });
      if (init?.method === 'PUT') {
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        writes.push(body);
        settings = { ...settings, network: { ...(settings.network as object), ...(body.network as object) } };
      }
      return new Response(JSON.stringify(settings), { status: 200 });
    }),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <NetworkPanel />
    </QueryClientProvider>,
  );
  return writes;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('NetworkPanel (PAN-6047)', () => {
  it('sits directly after General in the Browser settings', () => {
    const ids = BROWSER_SETTINGS_SUBSECTIONS.map((section) => section.label);
    expect(ids[ids.indexOf('General') + 1]).toBe('Network');
  });

  it('saves localhost labels on through network.localhostLabels', async () => {
    const writes = renderPanel();
    fireEvent.click(await screen.findByRole('switch', { name: 'Open dev servers at *.preview.localhost names' }));
    await waitFor(() => expect(writes).toContainEqual({ network: { localhostLabels: true } }));
  });

  it('saves the phone switch off through network.phoneTunnel (PAN-6051)', async () => {
    const writes = renderPanel();
    const toggle = await screen.findByRole('switch', { name: 'Let paired phones open dev servers natively' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    await waitFor(() => expect(writes).toContainEqual({ network: { phoneTunnel: false } }));
  });

  it('lists one row per linked machine in each checklist and saves a checked exception', async () => {
    const writes = renderPanel();
    await waitFor(() => expect(screen.getAllByRole('checkbox', { name: 'laptop' })).toHaveLength(2));
    expect(screen.getAllByRole('checkbox', { name: 'fly-abc' })).toHaveLength(2);
    expect(screen.queryByRole('checkbox', { name: 'workstation' })).toBeNull();
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'laptop' })[0]!);
    await waitFor(() => expect(writes).toContainEqual({ network: { linkedRoutingExceptions: ['env-lap'] } }));
  });

  it('saves the upstream proxy URL when the field loses focus', async () => {
    const writes = renderPanel();
    const field = await screen.findByRole('textbox', { name: 'Upstream proxy URL' });
    fireEvent.change(field, { target: { value: ' socks5://127.0.0.1:1080 ' } });
    fireEvent.blur(field);
    await waitFor(() => expect(writes).toContainEqual({ network: { upstreamProxy: { url: 'socks5://127.0.0.1:1080' } } }));
  });
});
