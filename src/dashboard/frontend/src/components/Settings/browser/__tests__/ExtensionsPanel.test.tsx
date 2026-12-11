import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserExtensionList, BrowserExtensionView } from '@overdeck/contracts';
import { DialogProvider } from '../../../DialogProvider';
import { ExtensionsPanel } from '../ExtensionsPanel';
import { BROWSER_SETTINGS_SUBSECTIONS } from '../subsections';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

// PAN-6048 WI-20: Settings → Browser → Extensions (§6).

const A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const B = 'nngceckbapebfimnlniiiahkandclblb';

const view = (id: string, name: string, overrides: Partial<BrowserExtensionView> = {}): BrowserExtensionView => ({
  id,
  name,
  version: '1.0',
  source: 'webstore',
  sourcePath: null,
  description: '',
  iconPath: null,
  permissions: [],
  hostPermissions: [],
  optionalPermissions: [],
  optionalHostPermissions: [],
  optionsPage: null,
  popupPage: null,
  sidePanelPage: null,
  hasWorker: true,
  nativeMessaging: false,
  unsupported: [],
  installedAt: 1,
  updatedAt: 1,
  profiles: [{ extensionId: id, profileId: 'default', enabled: true, pinned: false, granted: { permissions: [], hostPermissions: [] } }],
  heldUpdate: null,
  nativeHosts: [],
  nativeHostsMessage: null,
  ...overrides,
});

const calls: Array<{ method: string; url: string }> = [];

function renderPanel(extensions: BrowserExtensionView[]) {
  const list: BrowserExtensionList = { status: { enabled: true, policy: { locked: false, message: null }, partitions: [] }, extensions };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      calls.push({ method: init?.method ?? 'GET', url });
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      if (url === '/api/browser/extensions') return new Response(JSON.stringify(list), { status: 200 });
      if (url === '/api/browser/profiles') {
        return new Response(JSON.stringify({ profiles: [{ id: 'default', name: 'Default' }, { id: 'incognito', name: 'Incognito' }, { id: 'p-0a1b2c3d', name: 'Work' }] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <ExtensionsPanel />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  calls.length = 0;
});

describe('ExtensionsPanel', () => {
  it('renders one row with an on/off switch per installed extension', async () => {
    renderPanel([view(A, 'Alpha'), view(B, 'Beta', { source: 'unpacked', sourcePath: '/src/beta', profiles: [] })]);
    const rows = await screen.findAllByTestId('extension-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByRole('switch', { name: 'Alpha in this profile' })).toBeTruthy();
    expect(within(rows[1]!).getByRole('switch', { name: 'Beta in this profile' })).toBeTruthy();
    expect(within(rows[1]!).getByText('Unpacked: /src/beta')).toBeTruthy();
    expect(within(rows[1]!).getByRole('button', { name: 'Reload from folder' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Incognito' })).toBeNull();
  });

  it('asks before removing and then deletes the extension', async () => {
    renderPanel([view(A, 'Alpha')]);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    expect(await screen.findByText('Remove "Alpha"? Its data in every profile is deleted.')).toBeTruthy();
    // The confirm dialog's button is the last "Remove" on screen.
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' }).at(-1)!);
    await waitFor(() => expect(calls).toContainEqual({ method: 'DELETE', url: `/api/browser/extensions/${A}` }));
  });

  it('shows a held update with Review access', async () => {
    renderPanel([view(A, 'Alpha', { heldUpdate: { version: '2.0', newWarnings: ['Read and change all your data on all websites'] } })]);
    expect(await screen.findByText('Update to 2.0 needs new access')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Review access' }));
    expect(await screen.findByText('Update "Alpha" to 2.0?')).toBeTruthy();
    expect(screen.getByText('Read and change all your data on all websites')).toBeTruthy();
  });

  it('is listed after Agents & memory', () => {
    const ids = BROWSER_SETTINGS_SUBSECTIONS.map((entry) => entry.id);
    expect(ids.indexOf('browser-extensions')).toBe(ids.indexOf('browser-agents') + 1);
    expect(BROWSER_SETTINGS_SUBSECTIONS.find((entry) => entry.id === 'browser-extensions')?.label).toBe('Extensions');
  });
});
