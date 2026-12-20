/** PAN-6896 WI-14: the GitHub App card in every setup state. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { GITHUB_APP_RELAY_NOTICE, type GitHubAppCheck, type GitHubAppRequirement, type GitHubAppView } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json' })),
}));

import { GitHubConnectCard } from '../GitHubConnectCard';

const START_URL = 'http://localhost:3011/oauth/github-app/start?state=abc';
const ISSUES: GitHubAppRequirement = { kind: 'permission', name: 'issues', label: 'Issues', access: 'write', tier: 'required', reason: 'Overdeck reads your issues.' };
const PUSH: GitHubAppRequirement = { kind: 'event', name: 'push', label: 'Push', access: null, tier: 'required', reason: 'Overdeck sees new commits.' };
const WORKFLOWS: GitHubAppRequirement = { kind: 'permission', name: 'workflows', label: 'Workflows', access: 'write', tier: 'optional', reason: 'Only some users need this.' };
const ISSUES_WRITE: GitHubAppRequirement = { kind: 'permission', name: 'issues', label: 'Issues', access: 'write', tier: 'optional', reason: 'Overdeck can file follow-up issues.' };
const WORKFLOW_RUN: GitHubAppRequirement = {
  kind: 'event', name: 'workflow_run', label: 'Workflow run', access: null, tier: 'optional',
  reason: 'Overdeck knows at once which workflow a CI run belongs to.', alsoAsks: 'Actions (read-only)',
};
const COMPLETE: GitHubAppCheck = {
  checkedAt: '2026-12-20T00:00:00.000Z', slug: 'overdeck-octo', permissionsUrl: 'https://github.com/settings/apps/overdeck-octo/permissions',
  missing: [], installations: [], error: null,
};
const BASE: GitHubAppView = {
  state: 'none', slug: null, installUrl: null, canConnect: true, blockedReason: null,
  owners: [{ kind: 'user', login: 'octo' }, { kind: 'organization', login: 'acme' }],
  connect: { state: 'idle', startUrl: null, message: null, deleteUrl: null },
  requirements: [ISSUES, PUSH, WORKFLOWS, ISSUES_WRITE, WORKFLOW_RUN], check: null, missingSince: null,
};

let view: unknown;
let client: QueryClient;
const requests: Array<{ method: string; path: string; body: unknown }> = [];
const reads = () => requests.filter(({ method }) => method === 'GET').length;

async function show(next: Partial<GitHubAppView>) {
  view = { ...BASE, ...next };
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><GitHubConnectCard /></QueryClientProvider>);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
}
const settle = (ms = 1) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  requests.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    requests.push({ method: init?.method ?? 'GET', path: String(input), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (String(input).endsWith('/connect')) {
      view = { ...BASE, connect: { ...BASE.connect, state: 'pending', startUrl: START_URL } };
      return Response.json({ startUrl: START_URL });
    }
    return Response.json(view);
  }));
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('without an App', () => {
  it('shows every required row with its reason, and no checkbox, before Connect is pressed', async () => {
    await show({});
    for (const { reason } of [ISSUES, PUSH]) {
      expect(screen.getByText(new RegExp(reason))).toBeInTheDocument();
      expect(screen.getByText(new RegExp(reason)).closest('div')?.querySelector('input[type="checkbox"]')).toBeNull();
    }
    expect(screen.getByText(GITHUB_APP_RELAY_NOTICE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect GitHub' })).toBeEnabled();
    await settle(10_000);
    expect(reads()).toBe(1);
  });

  it('settings-picker.ac1, ac4: shows every optional row with an unchecked checkbox, its reason and what a row also asks for', async () => {
    await show({});
    for (const { reason } of [WORKFLOWS, ISSUES_WRITE, WORKFLOW_RUN]) expect(screen.getByText(new RegExp(reason))).toBeInTheDocument();
    for (const checkbox of screen.getAllByRole('checkbox')) expect(checkbox).not.toBeChecked();
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    expect(screen.getByText(/Also asks for Actions \(read-only\)\./)).toBeInTheDocument();
  });

  it('connects the chosen owner, then shows the link and polls', async () => {
    await show({});
    fireEvent.change(screen.getByLabelText('Owner'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub' }));
    await settle();
    expect(requests.find(({ method }) => method === 'POST')).toEqual({
      method: 'POST', path: '/api/github/app/connect', body: { kind: 'organization', login: 'acme' },
    });
    expect(screen.getByRole('link', { name: 'Open GitHub' })).toHaveAttribute('href', START_URL);
    expect(screen.getByText('Waiting for GitHub…')).toBeInTheDocument();
    const before = reads();
    await settle(2_000);
    expect(reads()).toBe(before + 1);
  });

  it('settings-picker.ac2: sends a body without optional when nothing is picked', async () => {
    await show({});
    fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub' }));
    await settle();
    expect(requests.find(({ method }) => method === 'POST')).toEqual({
      method: 'POST', path: '/api/github/app/connect', body: { kind: 'user', login: 'octo' },
    });
  });

  it('settings-picker.ac3: sends optional with the picked row when its checkbox is checked', async () => {
    await show({});
    fireEvent.click(screen.getByText(new RegExp(ISSUES_WRITE.reason)));
    fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub' }));
    await settle();
    expect(requests.find(({ method }) => method === 'POST')).toEqual({
      method: 'POST', path: '/api/github/app/connect', body: { kind: 'user', login: 'octo', optional: ['issues:write'] },
    });
  });

  it('opens GitHub through the desktop app and not in a child window', async () => {
    const openExternal = vi.fn(async () => undefined);
    vi.stubGlobal('overdeckBridge', { openExternal });
    await show({ connect: { ...BASE.connect, state: 'pending', startUrl: START_URL } });
    expect(fireEvent.click(screen.getByRole('link', { name: 'Open GitHub' }))).toBe(false);
    expect(openExternal).toHaveBeenCalledWith(START_URL);
  });

  it('shows a failure, where to delete the App, and Connect again', async () => {
    await show({ connect: { state: 'failed', startUrl: null, message: 'GitHub refused the setup code (404).', deleteUrl: 'https://github.com/settings/apps' } });
    expect(screen.getByRole('alert')).toHaveTextContent('GitHub refused the setup code (404).');
    expect(screen.getByRole('link', { name: 'Delete the unfinished App on GitHub' })).toHaveAttribute('href', 'https://github.com/settings/apps');
    expect(screen.getByRole('button', { name: 'Connect GitHub' })).toBeInTheDocument();
  });

  it('gives a viewer that may not connect the reason or the CLI hint, and no button', async () => {
    await show({ canConnect: false, owners: [] });
    expect(screen.getByText('pan github connect')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    cleanup();
    await show({ canConnect: false, owners: [], blockedReason: 'This is a second dashboard.' });
    expect(screen.getByText('This is a second dashboard.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('with an App', () => {
  it('names the missing file of an incomplete setup', async () => {
    await show({ state: 'incomplete', canConnect: false, blockedReason: 'private-key.pem is missing in ~/.overdeck/github-app.' });
    expect(screen.getByText(/private-key\.pem is missing/)).toBeInTheDocument();
  });

  it('links to the install page and polls every 2 s until the App is connected', async () => {
    const installUrl = 'https://github.com/apps/overdeck-octo/installations/new';
    await show({ state: 'created', slug: 'overdeck-octo', installUrl, canConnect: false });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    expect(screen.getByRole('link', { name: 'Install on your repositories' })).toHaveAttribute('href', installUrl);
    expect(screen.getByText('Waiting for the installation…')).toBeInTheDocument();
    await settle(2_000);
    expect(reads()).toBe(2);
    // The id is stored a moment before the first check answers; the card must not stop there.
    view = { ...BASE, state: 'connected', slug: 'overdeck-octo', canConnect: false, check: null };
    await settle(2_000);
    expect(screen.getByText('Not checked yet')).toBeInTheDocument();
    expect(invalidate).not.toHaveBeenCalled();
    view = { ...BASE, state: 'connected', slug: 'overdeck-octo', canConnect: false, check: COMPLETE };
    await settle(2_000);
    expect(screen.getByText('All required permissions and events are there.')).toBeInTheDocument();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['github-identities'] });
    await settle(20_000);
    expect(reads()).toBe(4);
  });

  it('shows each missing row with its link, and checks again', async () => {
    const reviewUrl = 'https://github.com/organizations/acme/settings/installations/2';
    await show({
      state: 'connected', slug: 'overdeck-octo', canConnect: false,
      check: {
        ...COMPLETE,
        missing: [{ ...ISSUES, current: 'read' }],
        installations: [{ id: '2', account: 'acme', missing: [{ ...PUSH, current: null }], reviewUrl }],
      },
    });
    const missing = within(screen.getByTestId('github-app-missing'));
    expect(missing.getByText(/read and write, now read/)).toHaveTextContent(ISSUES.reason);
    expect(missing.getByText(new RegExp(PUSH.reason))).toBeInTheDocument();
    expect(missing.getByRole('link', { name: "Open the App's permissions" })).toHaveAttribute('href', COMPLETE.permissionsUrl);
    expect(missing.getByRole('link', { name: 'Accept on acme' })).toHaveAttribute('href', reviewUrl);
    view = { ...BASE, state: 'connected', slug: 'overdeck-octo', canConnect: false, check: COMPLETE };
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await settle();
    expect(requests.at(-1)).toMatchObject({ method: 'POST', path: '/api/github/app/check' });
    expect(screen.getByText('All required permissions and events are there.')).toBeInTheDocument();
  });

  it('does not call an App complete when the check failed', async () => {
    await show({ state: 'connected', slug: 'overdeck-octo', check: { ...COMPLETE, error: 'Overdeck could not reach GitHub.' } });
    expect(screen.getByText('Overdeck could not reach GitHub.')).toBeInTheDocument();
    expect(screen.queryByText('All required permissions and events are there.')).not.toBeInTheDocument();
  });

  it('settings-optional.ac1: lists the optional rows the registration lacks with a link to the permissions page', async () => {
    const optionalRow = { ...WORKFLOWS, current: null };
    await show({
      state: 'connected', slug: 'overdeck-octo', canConnect: false,
      check: { ...COMPLETE, optionalMissing: [optionalRow] },
    });
    expect(screen.getByText('All required permissions and events are there.')).toBeInTheDocument();
    const optional = within(screen.getByTestId('github-app-optional'));
    expect(optional.getByText('Optional, not granted')).toBeInTheDocument();
    expect(optional.getByText(new RegExp(optionalRow.reason))).toBeInTheDocument();
    expect(optional.getByRole('link', { name: "App's permissions" })).toHaveAttribute('href', COMPLETE.permissionsUrl);
  });

  it('review-fix: shows an optional row an installation has not accepted, named by account and linked to its reviewUrl', async () => {
    const optionalRow = { ...ISSUES_WRITE, current: 'read' };
    const reviewUrl = 'https://github.com/organizations/acme/settings/installations/2';
    await show({
      state: 'connected', slug: 'overdeck-octo', canConnect: false,
      check: {
        ...COMPLETE,
        installations: [{ id: '2', account: 'acme', missing: [], optionalMissing: [optionalRow], reviewUrl }],
      },
    });
    expect(screen.getByText('All required permissions and events are there.')).toBeInTheDocument();
    const optional = within(screen.getByTestId('github-app-optional'));
    expect(optional.getByText('Optional, not granted')).toBeInTheDocument();
    expect(optional.getByText(new RegExp(optionalRow.reason))).toBeInTheDocument();
    expect(optional.getByRole('link', { name: 'Accept on acme' })).toHaveAttribute('href', reviewUrl);
  });

  it('settings-optional.ac2: renders with no optional group when the check has no optionalMissing field', async () => {
    await show({ state: 'connected', slug: 'overdeck-octo', canConnect: false, check: COMPLETE });
    expect(screen.getByText('All required permissions and events are there.')).toBeInTheDocument();
    expect(screen.queryByTestId('github-app-optional')).not.toBeInTheDocument();
  });

  it('settings-optional.ac4: renders checks read and checks write in one list with no duplicate-key warning', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const checksRead = { kind: 'permission' as const, name: 'checks', label: 'Checks', access: 'read' as const, tier: 'required' as const, reason: 'Read reason.', current: null };
    const checksWrite = { kind: 'permission' as const, name: 'checks', label: 'Checks', access: 'write' as const, tier: 'required' as const, reason: 'Write reason.', current: null };
    await show({
      state: 'connected', slug: 'overdeck-octo', canConnect: false,
      check: { ...COMPLETE, missing: [checksRead, checksWrite] },
    });
    const missing = within(screen.getByTestId('github-app-missing'));
    expect(missing.getByText(new RegExp(checksRead.reason))).toBeInTheDocument();
    expect(missing.getByText(new RegExp(checksWrite.reason))).toBeInTheDocument();
    for (const call of warn.mock.calls) expect(String(call[0])).not.toMatch(/same key/);
    warn.mockRestore();
  });
});

it('survives an answer of another shape', async () => {
  await show({});
  cleanup();
  view = {};
  render(<QueryClientProvider client={new QueryClient()}><GitHubConnectCard /></QueryClientProvider>);
  await settle();
  expect(screen.getByText(/status is unavailable/)).toBeInTheDocument();
});
