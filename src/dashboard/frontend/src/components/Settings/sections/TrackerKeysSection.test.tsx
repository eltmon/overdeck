import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DialogProvider } from '../../DialogProvider';
import { TrackerKeysSection } from './TrackerKeysSection';
import type { SettingsConfig } from '../types';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

/** What GET /api/anywhere/integrations answers; null answers 503. */
let integrations: Record<string, unknown> | null = null;
const answer = (over: Record<string, unknown> = {}) => ({
  directory: { signedIn: true, state: 'online' }, environmentId: 'env', installs: [], installsError: null, requests: [],
  delegation: { linear: false }, jiraSignIn: 'available', jiraBindings: { defaultSite: null, sites: [] }, ...over,
});
beforeEach(() => {
  integrations = null;
  vi.stubGlobal('fetch', vi.fn(async (input: string) => input.startsWith('/api/anywhere/integrations') && integrations
    ? Response.json(integrations)
    : Response.json({ error: 'down' }, { status: 503 })));
});
afterEach(() => vi.unstubAllGlobals());

function Stateful({ initial, onChange }: { initial: Partial<SettingsConfig>; onChange: ReturnType<typeof vi.fn> }) {
  const [formData, setFormData] = useState(initial as SettingsConfig);
  return <TrackerKeysSection formData={formData} onSettingsChange={(next, options) => { onChange(next, options); setFormData(next); }} />;
}

function renderSection(formData: Partial<SettingsConfig> = {}) {
  const onSettingsChange = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DialogProvider><Stateful initial={formData} onChange={onSettingsChange} /></DialogProvider>
    </QueryClientProvider>,
  );
  return onSettingsChange;
}

describe('TrackerKeysSection (PAN-8217)', () => {
  it('has a row for each tracker with one key, and the Jira box instead of Jira rows', () => {
    renderSection();
    for (const name of ['Linear', 'GitHub', 'GitLab', 'Rally']) expect(screen.getByLabelText(name)).toBeTruthy();
    for (const name of ['Jira API token', 'Jira account email', 'Jira site URL']) expect(screen.queryByLabelText(name)).toBeNull();
    expect(screen.queryByText(/JIRA_/)).toBeNull();
    expect(screen.getByText('Keys for your issue trackers. A key saved here is used before one from the environment.')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Connect Jira' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Check and save' })).toBeTruthy();
  });

  it('puts a saved Jira token into the settings of the page, beside a change made during the check', async () => {
    integrations = answer();
    const respond = vi.mocked(fetch).getMockImplementation()!;
    let finish: () => void = () => {};
    const written = { jira: '••••••••4321', jira_email: 'ada@example.com', jira_base_url: 'https://acme.atlassian.net' };
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (input !== '/api/trackers/jira/token') return respond(input, init);
      await new Promise<void>((resolve) => { finish = resolve; });
      return Response.json({ site: 'https://acme.atlassian.net', name: 'Ada', keys: written });
    });
    const onSettingsChange = renderSection({ tracker_keys: { jira_email: 'old@example.com' } });
    fireEvent.change(screen.getByLabelText('Jira site'), { target: { value: 'https://acme.atlassian.net' } });
    fireEvent.change(screen.getByLabelText('API token'), { target: { value: 'typed-value' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check and save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/trackers/jira/token', expect.anything()));
    fireEvent.change(screen.getByLabelText('Linear'), { target: { value: 'changed-meanwhile' } });
    finish();
    await screen.findByText(/Signed in to acme\.atlassian\.net as Ada/);
    expect(onSettingsChange.mock.calls.at(-1)?.[0]).toEqual({ tracker_keys: { ...written, linear: 'changed-meanwhile' } });
    fireEvent.change(screen.getByLabelText('GitHub'), { target: { value: 'later' } });
    expect(onSettingsChange.mock.calls.at(-1)?.[0]).toEqual({ tracker_keys: { ...written, linear: 'changed-meanwhile', github: 'later' } });
  });

  it('keeps an unsaved key across the sign-in tab', async () => {
    integrations = answer();
    renderSection();
    await screen.findByRole('button', { name: 'Connect Jira' });
    fireEvent.change(screen.getByLabelText('Linear'), { target: { value: 'typed-not-saved' } });
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect((screen.getByLabelText('Linear') as HTMLInputElement).value).toBe('typed-not-saved'));
  });
});
