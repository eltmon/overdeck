import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentsPanel } from '../AgentsPanel';

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

// PAN-6042 WI-18: Settings → Browser → Agents & memory (§5.11).

const SETTINGS = { enabled: true, projects: {} as Record<string, boolean>, privateNetwork: 'loopback', policy: null as unknown };
const PROJECTS = [
  { key: 'acme', name: 'Acme', path: '/p/acme' },
  { key: 'overdeck', name: 'overdeck', path: '/p/overdeck' },
];

function mount(settings: typeof SETTINGS) {
  const writes: unknown[] = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/registered-projects')) return new Response(JSON.stringify(PROJECTS), { status: 200 });
    // PAN-6052: the Captures section at the end of the panel.
    if (url.includes('/api/browser/captures')) return new Response(JSON.stringify({ captures: [], count: 0, totalBytes: 0, directory: '/c' }), { status: 200 });
    if (init?.method === 'PUT') {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      writes.push(body);
      return new Response(JSON.stringify({ ...settings, ...body }), { status: 200 });
    }
    return new Response(JSON.stringify(settings), { status: 200 });
  }) as unknown as typeof fetch;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <AgentsPanel />
    </QueryClientProvider>,
  );
  return writes;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AgentsPanel (PAN-6042)', () => {
  it('turns agent browser use off with PUT enabled false', async () => {
    const writes = mount(SETTINGS);
    const toggle = screen.getByRole('switch', { name: 'Let agents use the browser' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    fireEvent.click(toggle);
    await waitFor(() => expect(writes).toEqual([{ enabled: false }]));
  });

  it('sets a project override Off and removes it', async () => {
    const writes = mount({ ...SETTINGS, projects: { acme: true } });
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Off' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('radio', { name: 'Off' }));
    await waitFor(() => expect(writes).toEqual([{ projects: { acme: false } }]));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(writes).toContainEqual({ projects: { acme: null } }));
  });

  it('adds a project override opposite to the switch', async () => {
    const writes = mount(SETTINGS);
    const select = await screen.findByRole('combobox', { name: 'Project' });
    await waitFor(() => expect(screen.getByRole('option', { name: 'overdeck' })).toBeInTheDocument());
    fireEvent.change(select, { target: { value: 'overdeck' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add project override' }));
    await waitFor(() => expect(writes).toEqual([{ projects: { overdeck: false } }]));
  });

  it('writes the private network choice', async () => {
    const writes = mount(SETTINGS);
    const select = screen.getByRole('combobox', { name: 'Private network' });
    await waitFor(() => expect(select).not.toBeDisabled());
    fireEvent.change(select, { target: { value: 'none' } });
    await waitFor(() => expect(writes).toEqual([{ privateNetwork: 'none' }]));
  });

  it('disables the switch under a locked policy and names the organization', async () => {
    mount({ ...SETTINGS, enabled: false, policy: { organization: 'Acme IT', supportUrl: 'https://it.acme.example', lockedAgentAccess: false, invalid: null } });
    await waitFor(() => expect(screen.getByText(/Set by Acme IT/)).toBeInTheDocument());
    expect(screen.getByRole('switch', { name: 'Let agents use the browser' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('link', { name: 'Support' })).toHaveAttribute('href', 'https://it.acme.example');
  });

  it('shows an invalid policy message', async () => {
    mount({ ...SETTINGS, policy: { organization: '', supportUrl: null, lockedAgentAccess: null, invalid: '/etc/overdeck/policy.json: schemaVersion must be 1' } });
    await waitFor(() => expect(screen.getByText('/etc/overdeck/policy.json: schemaVersion must be 1')).toBeInTheDocument());
  });
});

describe('AgentsPanel unsent notes line (PAN-6041)', () => {
  it('says agents can read unsent notes and names the tool and the verb as code', () => {
    mount(SETTINGS);
    const line = screen.getByText((_, element) => element?.tagName === 'P' && element.textContent?.startsWith('Agents can read notes you have not sent yet') === true);
    const codes = Array.from(line.querySelectorAll('code')).map((code) => code.textContent);
    expect(codes).toEqual(['browser_annotations', 'pan browser annotations']);
  });
});
