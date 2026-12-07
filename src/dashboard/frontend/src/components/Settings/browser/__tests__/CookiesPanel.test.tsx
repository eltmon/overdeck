import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserCookieImportSourceList } from '@overdeck/contracts';
import { useCookieImportWizard } from '../../../../lib/cookieImportWizardStore';
import { DialogProvider } from '../../../DialogProvider';
import { CookiesPanel } from '../CookiesPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

// PAN-6045 WI-20: the import row, the session-cookie toggle and the disclosure (§5.15).

const sources = (overrides: Partial<BrowserCookieImportSourceList> = {}): BrowserCookieImportSourceList => ({
  machine: 'workstation',
  platform: 'linux',
  sources: [],
  policy: { allowed: true, message: null, organization: null, supportUrl: null },
  lastImport: null,
  importedProfileIds: [],
  ...overrides,
});

const writes: unknown[] = [];

function renderPanel(list: BrowserCookieImportSourceList) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (init?.method === 'PUT') {
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        writes.push(body);
        return new Response(JSON.stringify({ keepSessionCookies: body.keepSessionCookies }), { status: 200 });
      }
      if (url.startsWith('/api/browser/cookie-import/sources')) return new Response(JSON.stringify(list), { status: 200 });
      if (url.startsWith('/api/browser/settings')) return new Response(JSON.stringify({ keepSessionCookies: true }), { status: 200 });
      return new Response('{}', { status: 200 });
    }),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <CookiesPanel />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  writes.length = 0;
  useCookieImportWizard.getState().close();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('CookiesPanel import and session rows (PAN-6045)', () => {
  it('shows the last import, or that there is none', async () => {
    renderPanel(
      sources({
        lastImport: {
          profileId: 'p-1',
          profileName: 'ACME staging',
          sourceLabel: 'Chrome · Work',
          imported: 388,
          skipped: 4,
          importedAt: '2026-12-02T09:30:00.000Z',
        },
      }),
    );
    expect(await screen.findByText('Imported 388 cookies from Chrome · Work into ACME staging on 2026-12-02.')).toBeInTheDocument();
  });

  it('says no cookies were imported yet, and opens the wizard with no target', async () => {
    renderPanel(sources());
    expect(await screen.findByText('No cookies imported yet.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Import cookies…' }));
    expect(useCookieImportWizard.getState()).toMatchObject({ isOpen: true, targetProfileId: null, opener: null });
    expect(screen.getByText('Cookies are copied once into the profile you choose. Google sign-ins are never imported.')).toBeInTheDocument();
  });

  it('disables the button and shows the policy message when import is off', async () => {
    renderPanel(sources({ policy: { allowed: false, message: 'Acme IT turned off cookie import on this machine.', organization: 'Acme IT', supportUrl: null } }));
    expect(await screen.findByText('Acme IT turned off cookie import on this machine.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import cookies…' })).toBeDisabled();
  });

  it('turning the toggle off writes keepSessionCookies false', async () => {
    renderPanel(sources());
    const toggle = await screen.findByRole('switch', { name: 'Keep sign-ins that end when the browser closes' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-disabled', 'false'));
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(toggle);
    await waitFor(() => expect(writes).toEqual([{ keepSessionCookies: false }]));
  });
});
