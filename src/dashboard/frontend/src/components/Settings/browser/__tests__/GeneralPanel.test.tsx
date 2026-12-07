import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeneralPanel } from '../GeneralPanel';
import { BROWSER_SETTINGS_SUBSECTIONS } from '../subsections';

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

const baseSettings = {
  defaultProfileId: 'default', scope: 'shared', identity: 'standard', executable: null,
  searchEngine: 'duckduckgo', customSearchUrl: '', openLinksIn: 'overdeck', homePage: null,
  defaultZoom: 100, defaultAppearance: 'system', defaultViewport: { _tag: 'Fill' }, downloadsDir: '/home/user/Downloads', keepSessionCookies: true, offerToSavePasswords: true, passwordFillReauth: false,
};

function renderPanel(overrides: Record<string, unknown> = {}) {
  const writes: unknown[] = [];
  let settings = { ...baseSettings, ...overrides };
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(init.body as string);
      writes.push(body);
      settings = { ...settings, ...body };
    }
    return new Response(JSON.stringify(settings), { status: 200 });
  }));
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><GeneralPanel /></QueryClientProvider>);
  return writes;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('GeneralPanel (PAN-6039 WI-40)', () => {
  it('keeps an invalid custom template local and explains that it needs %s', async () => {
    const writes = renderPanel({ searchEngine: 'custom' });
    const input = await screen.findByRole('textbox', { name: 'Custom search URL' });
    fireEvent.change(input, { target: { value: 'https://x.test/?q=a' } });

    expect(screen.getByRole('alert')).toHaveTextContent('The template needs %s.');
    expect(writes).toEqual([]);
  });

  it('autosaves 125% as defaultZoom 125', async () => {
    const writes = renderPanel();
    const zoom = await screen.findByRole('combobox', { name: 'Default zoom' });
    fireEvent.change(zoom, { target: { value: '125' } });

    await waitFor(() => expect(writes).toEqual([{ defaultZoom: 125 }]));
  });

  it('starts the Browser settings navigation with Engine and General', () => {
    expect(BROWSER_SETTINGS_SUBSECTIONS.slice(0, 2).map(({ id, label }) => ({ id, label }))).toEqual([
      { id: 'browser-engine', label: 'Engine' },
      { id: 'browser-general', label: 'General' },
    ]);
  });
});
