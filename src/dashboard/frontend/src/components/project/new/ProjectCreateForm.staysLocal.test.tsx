/** PAN-8021: the Add-project form offers to keep a repository without a remote on this computer. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../../lib/wsTransport.js', () => ({
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'content-type': 'application/json' }),
}));
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/apiFetch.js', () => ({ fetchWithTimeout: fetchMock }));
vi.mock('../../../lib/telemetry.js', () => ({ capture: vi.fn() }));

import { ProjectCreateForm } from './ProjectCreateForm.js';
import { useProjectCreateIntent } from './useProjectCreateIntent.js';

const json = (body: unknown): Response => ({ ok: true, status: 200, json: async () => body }) as Response;
const BOX = 'Keep this project on this computer';

function Form() {
  const create = useProjectCreateIntent({ initialMode: 'existing' });
  return <ProjectCreateForm create={create} onChange={() => {}} onCancel={() => {}} />;
}

function open(suggestsStaysLocal: boolean) {
  fetchMock.mockImplementation((url: string) => Promise.resolve(json(url === '/api/projects/resolve'
    ? { mode: 'existing', key: 'acme', name: 'acme', path: '/home/op/acme', parentDir: '/home/op', homeDir: '/home/op', isGitRepository: true, findings: [], suggestsStaysLocal }
    : { key: 'acme', name: 'acme', path: '/home/op/acme' })));
  render(<QueryClientProvider client={new QueryClient()}><Form /></QueryClientProvider>);
}

async function create(): Promise<Record<string, unknown>> {
  const user = userEvent.setup();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add project' })).toBeEnabled());
  await user.click(screen.getByRole('button', { name: 'Add project' }));
  const sent = () => fetchMock.mock.calls.filter(([url]) => url === '/api/projects');
  await waitFor(() => expect(sent()).toHaveLength(1));
  return JSON.parse(String((sent()[0]![1] as RequestInit).body)) as Record<string, unknown>;
}

beforeEach(() => {
  fetchMock.mockReset();
  sessionStorage.clear();
});
afterEach(cleanup);

describe('Keep this project on this computer (never-policy.ac5)', () => {
  it('is ticked for a repository without a remote, and is sent', async () => {
    open(true);
    expect(await screen.findByRole('checkbox', { name: BOX })).toBeChecked();
    expect(await create()).toMatchObject({ staysLocal: true });
  });

  it('sends the answer of a person who unticks it', async () => {
    open(true);
    await userEvent.setup().click(await screen.findByRole('checkbox', { name: BOX }));
    expect(await create()).toMatchObject({ staysLocal: false });
  });

  it('is not there for a repository with a remote', async () => {
    open(false);
    expect(await create()).not.toHaveProperty('staysLocal');
    expect(screen.queryByRole('checkbox', { name: BOX })).toBeNull();
  });
});
