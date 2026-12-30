/** PAN-8217 WI-3: the Jira token form, against a mocked `POST /api/trackers/jira/token`. */
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JiraSiteStatus } from '../../../App/api';
import type { JiraBindingsView, JiraTokenKeys } from '../anywhere/integrationsApi';
import { JiraTokenForm, type JiraTokenValues } from './JiraTokenForm';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

const A = 'https://acme.atlassian.net';
const SAVED = '••••••••4321';
const problem = (site: string | null, repair: JiraSiteStatus['repair'] = 'token'): JiraSiteStatus => ({ site: site && new URL(site).origin, address: site, state: 'missing', message: 'x', repair });

let answer: { status: number; body: unknown };
let rows: JiraSiteStatus[];
/** Holds the tracker status back until it is called. */
let letStatusAnswer: () => void;
let sent: unknown[];
const onSaved = vi.fn();

beforeEach(() => {
  onSaved.mockReset();
  sent = [];
  rows = [];
  letStatusAnswer = () => undefined;
  answer = { status: 200, body: { site: A, name: 'Ada', keys: { jira: SAVED, jira_email: 'ada@example.com' } } };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (input === '/api/trackers/jira/token') {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json(answer.body, { status: answer.status });
    }
    return Response.json({ primary: 'linear', configured: [{ type: 'jira', name: 'Jira', hasKey: false, envVar: 'JIRA_API_TOKEN', isPrimary: false, jiraSites: rows }] });
  }));
});
afterEach(() => vi.unstubAllGlobals());

function renderForm({ saved = {}, bindings = null, initial = {} }: { saved?: JiraTokenKeys; bindings?: JiraBindingsView | null; initial?: JiraTokenValues } = {}) {
  function Host() {
    const [typed, setTyped] = useState(initial);
    const [focus, setFocus] = useState(0);
    return (
      <>
        <button type="button" onClick={() => setFocus(focus + 1)}>focus</button>
        <JiraTokenForm typed={typed} onTyped={(patch) => setTyped((old) => ({ ...old, ...patch }))} saved={saved} bindings={bindings} focusRequest={focus} onSaved={onSaved} />
      </>
    );
  }
  render(<QueryClientProvider client={new QueryClient()}><Host /></QueryClientProvider>);
}
const site = () => screen.getByLabelText('Jira site');
const email = () => screen.getByLabelText('E-mail');
const token = () => screen.getByLabelText('API token');
const submit = () => userEvent.click(screen.getByRole('button', { name: 'Check and save' }));

describe('JiraTokenForm (PAN-8217)', () => {
  it('sends what was typed, says who it is signed in as and hands on what was written', async () => {
    renderForm({ bindings: { defaultSite: A, sites: [{ site: A, state: 'selected', workspaceId: 'ada', refused: true }] } });
    expect(token()).toHaveAttribute('type', 'password');
    await userEvent.type(site(), 'acme.atlassian.net/');
    await userEvent.type(email(), 'ada@example.com');
    await userEvent.type(token(), 'typed-value');
    await submit();
    expect(await screen.findByRole('status')).toHaveTextContent('Signed in to acme.atlassian.net as Ada. The token is saved.');
    expect(sent).toEqual([{ site: 'acme.atlassian.net/', email: 'ada@example.com', token: 'typed-value', expectedPreviousId: 'ada' }]);
    expect(onSaved).toHaveBeenCalledExactlyOnceWith({ jira: SAVED, jira_email: 'ada@example.com' });
    expect(token()).toHaveValue('');
    expect(site()).toHaveValue(A);
  });

  it('leaves the name out when Jira gives none', async () => {
    answer = { status: 200, body: { site: A, name: null, keys: {} } };
    renderForm({ initial: { site: A, email: 'a@b.c', token: 'x' } });
    await submit();
    expect(await screen.findByRole('status')).toHaveTextContent('Signed in to acme.atlassian.net. The token is saved.');
  });

  it('shows each refusal at its field, until something is typed', async () => {
    renderForm({ initial: { site: A, email: 'a@b.c', token: 'x' } });
    for (const [field, input] of [['site', site], ['email', email], ['token', token]] as const) {
      answer = { status: 422, body: { error: `wrong ${field}`, code: 'x', field } };
      await submit();
      expect(await screen.findByRole('alert')).toHaveTextContent(`wrong ${field}`);
      expect(input()).toHaveAccessibleDescription(expect.stringContaining(`wrong ${field}`));
      expect(input()).toBeInvalid();
      await waitFor(() => expect(input()).toHaveFocus());
    }
    await userEvent.type(token(), 'y');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('shows a refusal without a field, and a dashboard that does not answer', async () => {
    renderForm({ initial: { site: A, email: 'a@b.c', token: 'x' } });
    answer = { status: 409, body: { error: 'changed in the meantime', code: 'binding_changed' } };
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('changed in the meantime');
    vi.mocked(fetch).mockRejectedValue(new Error('no network'));
    await submit();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('no network'));
  });

  it('can use the saved token without typing it', async () => {
    renderForm({ saved: { jira: SAVED, jira_email: 'saved@example.com', jira_base_url: A } });
    expect(site()).toHaveValue(A);
    expect(email()).toHaveValue('saved@example.com');
    expect(token()).toHaveValue('');
    expect(token()).toHaveAccessibleDescription(expect.stringContaining('A token is saved. Leave this empty to use it for a site that it already serves.'));
    await submit();
    await waitFor(() => expect(sent).toEqual([{ site: A, email: 'saved@example.com', token: null, expectedPreviousId: null }]));
  });

  it('fills in the configured address of the first site that needs a repair', async () => {
    rows = [problem(null), problem('https://fine.atlassian.net', null), problem('https://broken.example.com/jira')];
    renderForm({ saved: { jira_base_url: A } });
    await waitFor(() => expect(site()).toHaveValue('https://broken.example.com/jira'));
  });

  it('keeps what was typed when the status answers late', async () => {
    rows = [problem('https://broken.atlassian.net')];
    const status = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { letStatusAnswer = resolve; });
      return status(...args);
    });
    renderForm();
    await userEvent.type(site(), 'mine.example.com');
    await act(async () => letStatusAnswer());
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(site()).toHaveValue('mine.example.com');
  });

  it('keeps the site that showed at the first edit of another field', async () => {
    rows = [problem('https://broken.atlassian.net')];
    const status = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { letStatusAnswer = resolve; });
      return status(...args);
    });
    renderForm({ saved: { jira_base_url: A } });
    await userEvent.type(token(), 'x');
    await act(async () => letStatusAnswer());
    expect(site()).toHaveValue(A);
    await userEvent.type(email(), 'a@b.c');
    await submit();
    await waitFor(() => expect(sent).toEqual([{ site: A, email: 'a@b.c', token: 'x', expectedPreviousId: null }]));
  });

  it('links to the token page of Atlassian for Cloud, and asks for less at a Data Center site', async () => {
    renderForm();
    expect(screen.getByRole('link', { name: 'Create an API token at Atlassian' })).toHaveAttribute('href', 'https://id.atlassian.com/manage-profile/security/api-tokens');
    expect(screen.getByText('Overdeck keeps one Jira token and uses it for every site without its own sign-in.')).toBeInTheDocument();
    await userEvent.type(site(), 'https://jira.example.com');
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByLabelText('Personal access token')).toBeInTheDocument();
    expect(email()).toHaveAccessibleDescription('Not needed for Jira Data Center');
    // The first empty field that is needed.
    await userEvent.click(screen.getByRole('button', { name: 'focus' }));
    expect(screen.getByLabelText('Personal access token')).toHaveFocus();
  });
});
