import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DialogProvider } from '../../DialogProvider';
import { TrackerKeysSection } from './TrackerKeysSection';
import type { SettingsConfig } from '../types';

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

describe('TrackerKeysSection Jira rows (PAN-5152)', () => {
  it('renders the Jira token, email and site URL rows', () => {
    renderSection();

    expect(screen.getByText('Jira API token')).toBeTruthy();
    expect(screen.getByText('Jira account email')).toBeTruthy();
    expect(screen.getByText('Jira site URL')).toBeTruthy();
    expect(screen.getByText('JIRA_BASE_URL')).toBeTruthy();
  });

  it('writes tracker_keys.jira_base_url from a plain text input', () => {
    const onSettingsChange = renderSection({ tracker_keys: { linear: 'kept' } });

    const site = screen.getByLabelText('Jira site URL') as HTMLInputElement;
    expect(site.type).toBe('text');
    fireEvent.change(site, { target: { value: 'https://acme.atlassian.net' } });

    expect(onSettingsChange).toHaveBeenCalledWith(
      expect.objectContaining({ tracker_keys: { linear: 'kept', jira_base_url: 'https://acme.atlassian.net' } }),
      { debounce: true },
    );
  });

  it('keeps the email as text and the token as a password field', () => {
    renderSection();

    expect((screen.getByLabelText('Jira account email') as HTMLInputElement).type).toBe('text');
    expect((screen.getByLabelText('Jira API token') as HTMLInputElement).type).toBe('password');
  });
});

describe('TrackerKeysSection with Connect Jira (PAN-6924)', () => {
  const ROWS = ['Jira API token', 'Jira account email', 'Jira site URL'];
  const TITLE = 'Data Center token or existing Cloud token';

  it('puts the three Jira rows under the disclosure when the sign-in is offered, still editable', async () => {
    integrations = answer();
    const onSettingsChange = renderSection();
    const details = (await screen.findByText(TITLE)).closest('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    for (const name of ROWS) expect(within(details).getByLabelText(name)).toBeTruthy();
    expect(within(details).queryByLabelText('Linear')).toBeNull();
    expect(screen.getByRole('button', { name: 'Connect Jira' })).toBeTruthy();
    fireEvent.change(within(details).getByLabelText('Jira site URL'), { target: { value: 'https://jira.example.com' } });
    expect(onSettingsChange).toHaveBeenCalledWith(expect.objectContaining({ tracker_keys: { jira_base_url: 'https://jira.example.com' } }), { debounce: true });
  });

  it('keeps the rows as they were while the sign-in is unavailable or unknown, beside a failed site', async () => {
    for (const jiraSignIn of ['unavailable', 'unknown']) {
      integrations = answer({ jiraSignIn, jiraBindings: { defaultSite: null, sites: [{ site: 'https://a.atlassian.net', state: 'disconnected', workspaceId: null }] } });
      const { unmount } = render(
        <QueryClientProvider client={new QueryClient()}>
          <DialogProvider><TrackerKeysSection formData={{} as SettingsConfig} onSettingsChange={vi.fn()} /></DialogProvider>
        </QueryClientProvider>,
      );
      expect(await screen.findByRole('button', { name: 'Use an API token instead' })).toBeTruthy();
      expect(screen.queryByText(TITLE)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Connect Jira' })).toBeNull();
      for (const name of ROWS) expect(screen.getByLabelText(name)).toBeTruthy();
      unmount();
    }
  });

  it('keeps an unsaved key across the sign-in tab', async () => {
    integrations = answer();
    renderSection();
    await screen.findByText(TITLE);
    fireEvent.change(screen.getByLabelText('Linear'), { target: { value: 'typed-not-saved' } });
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect((screen.getByLabelText('Linear') as HTMLInputElement).value).toBe('typed-not-saved'));
  });
});
