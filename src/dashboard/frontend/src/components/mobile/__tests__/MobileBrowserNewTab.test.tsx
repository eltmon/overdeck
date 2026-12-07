import type { BrowserTabOwner } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MobileBrowserNewTab } from '../browser/MobileBrowserNewTab';

// PAN-6051 WI-8: the phone's new-tab sheet.

vi.mock('../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

const PROFILES = {
  profiles: [
    { id: 'default', name: 'Default', kind: 'persistent', builtIn: true, source: null, owner: null, bindings: [], cookies: 0, openTabs: 0, createdAt: null },
    { id: 'incognito', name: 'Incognito', kind: 'ephemeral', builtIn: true, source: null, owner: null, bindings: [], cookies: null, openTabs: 0, createdAt: null },
    { id: 'work', name: 'Work', kind: 'persistent', builtIn: false, source: null, owner: null, bindings: [], cookies: 3, openTabs: 0, createdAt: null },
  ],
  defaultProfileId: 'default',
};

const DEV_SERVERS = {
  servers: [
    { label: 'vite', url: 'http://localhost:5173/', port: 5173, status: 'running', source: 'discovered', owner: null, machine: null, pid: 9, processName: 'node', stoppable: true },
    { label: 'api', url: 'http://localhost:8080/', port: 8080, status: 'stopped', source: 'configured', owner: null, machine: null, pid: null, processName: null, stoppable: false },
  ],
  discovery: 'on',
  unreachable: [],
};

function renderSheet(owner: BrowserTabOwner | null = { kind: 'conversation', name: 'fix-login' }) {
  const posts: Array<Record<string, unknown>> = [];
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (url === '/api/browser/tabs' && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json({ tabId: 'tab-new' }, { status: 201 });
      }
      if (url === '/api/browser/settings') return Response.json({ defaultProfileId: 'default', searchEngine: 'duckduckgo', customSearchUrl: '' });
      if (url === '/api/browser/profiles') return Response.json(PROFILES);
      if (url.startsWith('/api/browser/dev-servers')) return Response.json(DEV_SERVERS);
      return new Response(null, { status: 404 });
    }),
  );
  const onOpened = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MobileBrowserNewTab owner={owner} onClose={() => {}} onOpened={onOpened} />
    </QueryClientProvider>,
  );
  return { posts, urls, onOpened };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const type = async (text: string) => {
  fireEvent.change(screen.getByRole('textbox', { name: 'Address' }), { target: { value: text } });
  // The search engine comes from the settings read.
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Profile' })).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: 'Go' }));
};

describe('MobileBrowserNewTab', () => {
  it('opens a typed host as an https URL and shows the new tab', async () => {
    const { posts, onOpened } = renderSheet();
    await type('example.com');
    await waitFor(() => expect(onOpened).toHaveBeenCalledWith('tab-new'));
    expect(posts).toEqual([{ owner: { kind: 'conversation', name: 'fix-login' }, url: 'https://example.com/' }]);
  });

  it('searches typed words with the configured engine', async () => {
    const { posts } = renderSheet();
    await type('two words');
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.url).toBe('https://duckduckgo.com/?q=two%20words');
  });

  it('sends the chosen profile, preselecting the default', async () => {
    const { posts } = renderSheet();
    const select = await screen.findByRole('combobox', { name: 'Profile' });
    expect((select as HTMLSelectElement).value).toBe('default');
    expect(screen.getByRole('option', { name: 'Incognito' })).toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'work' } });
    await type('example.com');
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ profileId: 'work' });
  });

  it("lists the owner's dev servers, each with Open", async () => {
    const { posts, urls } = renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Open vite' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ owner: { kind: 'conversation', name: 'fix-login' }, url: 'http://localhost:5173/' });
    expect(screen.getByRole('button', { name: 'Open api' })).toBeInTheDocument();
    expect(urls).toContain('/api/browser/dev-servers?conversation=fix-login');
  });

  it('opens a floating tab from the all-owners list and lists every dev server', async () => {
    const { posts, urls } = renderSheet(null);
    fireEvent.click(await screen.findByRole('button', { name: 'Open vite' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.owner).toEqual({ kind: 'floating' });
    expect(urls).toContain('/api/browser/dev-servers?all=1');
  });
});
