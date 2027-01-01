/**
 * PAN-8091: the Tickets repository project-settings control.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IssuesRepoSetting } from '../IssuesRepoSetting';
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';

const URL = '/api/projects/web/issues-repo';
const WARNING = 'acme/tickets is public. Everyone can read the tickets in it.';

let fetchControl: ReturnType<typeof installStrictFetchMock>;
let view: { value: string | null; code: string | null; unsupported: string | null; openWorkspaces: string[] };
let refusal: string | null;
let warning: string | null;
let posted: unknown[];

beforeEach(() => {
  view = { value: null, code: 'acme/web', unsupported: null, openWorkspaces: [] };
  refusal = null;
  warning = null;
  posted = [];
  fetchControl = installStrictFetchMock(({ method, url, init }) => {
    if (method === 'GET' && url === URL) return Response.json(view);
    if (method === 'POST' && url === URL) {
      const { value } = JSON.parse(String(init?.body)) as { value: string | null };
      posted.push(value);
      if (refusal) return Response.json({ error: refusal }, { status: 409 });
      view = { ...view, value };
      return Response.json({ ...view, warning });
    }
    if (method === 'POST' && url.endsWith('/api/dashboard/session')) return Response.json({ csrfToken: 'test-csrf-token' });
    return undefined;
  });
});

afterEach(async () => {
  await fetchControl.assertNoUnexpectedRequests();
});

async function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><IssuesRepoSetting projectKey="web" /></QueryClientProvider>);
  const field = await screen.findByRole('textbox', { name: 'Tickets repository' });
  return { field, save: screen.getByRole('button', { name: 'Save tickets repository' }) };
}

describe('IssuesRepoSetting', () => {
  it('shows the saved value, and nothing to save until it changes', async () => {
    view.value = 'acme/tickets';
    const { field, save } = await open();
    await waitFor(() => expect(field).toHaveValue('acme/tickets'));
    expect(field).toHaveAttribute('placeholder', 'Same as the code');
    expect(save).toBeDisabled();
  });

  it('saves the trimmed value and keeps the warning of the server visible', async () => {
    warning = WARNING;
    const { field, save } = await open();
    await waitFor(() => expect(field).toBeEnabled());
    fireEvent.change(field, { target: { value: ' acme/tickets ' } });
    fireEvent.click(save);
    expect(await screen.findByText(WARNING)).toBeInTheDocument();
    expect(field).toHaveValue('acme/tickets');
    expect(posted).toEqual(['acme/tickets']);
  });

  it('removes the setting with an empty field', async () => {
    view.value = 'acme/tickets';
    const { field, save } = await open();
    await waitFor(() => expect(field).toHaveValue('acme/tickets'));
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.click(save);
    await waitFor(() => expect(posted).toEqual([null]));
    await waitFor(() => expect(field).toBeEnabled());
    expect(field).toHaveValue('');
  });

  it('shows a refusal beside the field and keeps the typed text', async () => {
    refusal = 'GitHub shows no repository acme/typo to this computer. Check the name and your access. Nothing was saved.';
    const { field, save } = await open();
    await waitFor(() => expect(field).toBeEnabled());
    fireEvent.change(field, { target: { value: 'acme/typo' } });
    fireEvent.click(save);
    expect(await screen.findByRole('alert')).toHaveTextContent(refusal);
    expect(field).toHaveValue('acme/typo');
    expect(field).toBeEnabled();
  });

  it('is disabled with the reason while workspaces are open', async () => {
    view.openWorkspaces = ['WEB-3', 'WEB-9'];
    const { field, save } = await open();
    expect(await screen.findByText('web has open workspaces: WEB-3, WEB-9. Finish or remove them first.')).toBeInTheDocument();
    expect(field).toBeDisabled();
    expect(save).toBeDisabled();
  });

  it('shows the reason in place of the field when the tickets are elsewhere', async () => {
    view.unsupported = 'The tickets of web are in Jira, so it cannot have a tickets repository on GitHub.';
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><IssuesRepoSetting projectKey="web" /></QueryClientProvider>);
    expect(await screen.findByText(view.unsupported)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
