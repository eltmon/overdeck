import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogProvider } from '../../../DialogProvider';
import { SETTINGS_NAV_ITEMS } from '../../settingsPageConstants';
import { ProfilesPanel } from '../ProfilesPanel';
import { BrowserSection } from '../../sections/BrowserSection';

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

// PAN-6044 WI-17: Settings → Browser → Profiles (§5.15).

const view = (overrides: Record<string, unknown>) => ({
  builtIn: false, source: null, owner: null, bindings: [], cookies: null, openTabs: 0, createdAt: null, ...overrides,
});

const LIST = {
  profiles: [
    view({ id: 'default', name: 'Default', kind: 'persistent', builtIn: true, cookies: 412, openTabs: 2 }),
    view({ id: 'incognito', name: 'Incognito', kind: 'ephemeral', builtIn: true }),
    view({ id: 'p-11111111', name: 'From Chrome', kind: 'imported', source: { browserFamily: 'chrome', profileName: 'Work', importedAt: 't' }, cookies: 88 }),
    view({ id: 'm-issue-ACME-42', name: 'feature-acme-42', kind: 'managed', owner: { kind: 'issue', issueId: 'ACME-42' } }),
    view({ id: 'm-project-acme', name: 'acme', kind: 'managed', owner: { kind: 'project', projectKey: 'acme' } }),
    view({ id: 'p-22222222', name: 'Staging', kind: 'persistent', bindings: [{ kind: 'project', projectKey: 'overdeck' }], openTabs: 3 }),
  ],
  defaultProfileId: 'default',
  scope: 'shared',
  identity: 'standard',
  limits: { maxProfiles: 24, nameMaxLength: 48 },
};

function renderPanel() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <ProfilesPanel />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

function mockFetch(onWrite?: (method: string, url: string, body: unknown) => Response | undefined) {
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url === '/api/browser/profiles') return new Response(JSON.stringify(LIST), { status: 200 });
    if (method === 'GET' && url === '/api/registered-projects') return new Response(JSON.stringify([]), { status: 200 });
    // PAN-6052: the Captures section of Agents & memory.
    if (method === 'GET' && url === '/api/browser/captures') {
      return new Response(JSON.stringify({ captures: [], count: 0, totalBytes: 0, directory: '/c' }), { status: 200 });
    }
    // PAN-6048: Settings → Browser → Extensions.
    if (method === 'GET' && url === '/api/browser/extensions') {
      return new Response(JSON.stringify({ status: { enabled: true, policy: { locked: false, message: null }, partitions: [] }, extensions: [] }), { status: 200 });
    }
    if (method === 'GET' && url.startsWith('/api/browser/sites')) {
      return new Response(JSON.stringify({ profileId: 'default', permissions: [], display: [], certificates: [] }), { status: 200 });
    }
    if (method === 'GET' && url === '/api/browser/settings') {
      return new Response(JSON.stringify({
        defaultProfileId: 'default', scope: 'shared', identity: 'standard', executable: null,
        searchEngine: 'duckduckgo', customSearchUrl: '', openLinksIn: 'overdeck', homePage: null,
        defaultZoom: 100, defaultAppearance: 'system', defaultViewport: { _tag: 'Fill' }, downloadsDir: '/home/user/Downloads', keepSessionCookies: true, offerToSavePasswords: true, passwordFillReauth: false,
      }), { status: 200 });
    }
    if (method === 'GET' && url === '/api/browser/status') {
      return new Response(JSON.stringify({
        serverEpoch: 'epoch',
        engine: { ok: true, provider: 'bundled', executablePath: '/engine', version: '153', running: false, sandbox: true },
        warnings: [], tabs: { total: 0, live: 0, maxTabs: 32 }, memorySaver: { enabled: true, idleHours: 2 },
      }), { status: 200 });
    }
    const answer = onWrite?.(method, url, init?.body ? JSON.parse(init.body as string) : undefined);
    return answer ?? new Response(JSON.stringify({}), { status: 200 });
  }) as unknown as typeof fetch;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ProfilesPanel (PAN-6044)', () => {
  it('Settings nav lists Browser between Terminal and TTS', () => {
    const ids = SETTINGS_NAV_ITEMS.map((item) => item.id);
    expect(ids.slice(ids.indexOf('terminal'), ids.indexOf('terminal') + 3)).toEqual(['terminal', 'browser', 'tts']);
  });

  it('renders the Browser section with id browser and its Profiles sub-section', async () => {
    mockFetch();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <BrowserSection />
        </DialogProvider>
      </QueryClientProvider>,
    );
    expect(container.querySelector('section#browser')).not.toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'Browser' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Profiles' })).toHaveAttribute('href', '#browser-profiles');
    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Engine',
      'General',
      'Network',
      'Profiles',
      'Session & cookies',
      'Site settings',
      'Browser identity',
      'Passwords & passkeys',
      'Agents & memory',
      'Extensions',
      'Desktop app',
    ]);
    expect(await screen.findByTestId('browser-profiles-table')).toBeInTheDocument();
  });

  it('renders every kind with its source text and the default badge', async () => {
    mockFetch();
    renderPanel();
    const table = await screen.findByTestId('browser-profiles-table');
    const row = (id: string) => within(within(table).getByTestId(`browser-profile-row-${id}`));
    expect(row('default').getByText('Built in')).toBeInTheDocument();
    expect(row('default').getByText('default')).toBeInTheDocument();
    expect(row('default').getByText('412')).toBeInTheDocument();
    expect(row('incognito').getByText('Built in · cleared when the last tab closes')).toBeInTheDocument();
    expect(row('incognito').getByText('Ephemeral')).toBeInTheDocument();
    expect(row('incognito').getByText('—')).toBeInTheDocument();
    expect(row('p-11111111').getByText('Imported from Chrome · Work')).toBeInTheDocument();
    expect(row('m-issue-ACME-42').getByText('Managed for workspace feature-acme-42')).toBeInTheDocument();
    expect(row('m-project-acme').getByText('Managed for project acme')).toBeInTheDocument();
    expect(row('p-22222222').getByText('Used for new tabs in project overdeck')).toBeInTheDocument();
  });

  it('disables Delete on built-in profiles with the title', async () => {
    mockFetch();
    renderPanel();
    const row = within(await screen.findByTestId('browser-profile-row-default'));
    const remove = row.getByRole('button', { name: 'Delete' });
    expect(remove).toBeDisabled();
    expect(remove).toHaveAttribute('title', 'Built-in profiles cannot be deleted');
  });

  it("'One per workspace' writes the scope", async () => {
    const writes: Array<{ method: string; url: string; body: unknown }> = [];
    mockFetch((method, url, body) => {
      writes.push({ method, url, body });
      return new Response(JSON.stringify({ defaultProfileId: 'default', scope: 'workspace', identity: 'standard' }), { status: 200 });
    });
    renderPanel();
    fireEvent.click(await screen.findByRole('radio', { name: 'One per workspace' }));
    await waitFor(() => expect(writes).toContainEqual({ method: 'PUT', url: '/api/browser/settings', body: { scope: 'workspace' } }));
  });

  it('deletes a profile after the destructive confirm', async () => {
    const writes: string[] = [];
    mockFetch((method, url) => {
      writes.push(`${method} ${url}`);
      return new Response(JSON.stringify({ closedTabs: 3 }), { status: 200 });
    });
    renderPanel();
    const row = within(await screen.findByTestId('browser-profile-row-p-22222222'));
    fireEvent.click(row.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Delete Staging? Its 3 open tabs close and its cookies, history and site settings are deleted.')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(writes).toContain('DELETE /api/browser/profiles/p-22222222'));
  });
});
