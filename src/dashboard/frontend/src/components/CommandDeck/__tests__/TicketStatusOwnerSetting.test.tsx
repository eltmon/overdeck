/**
 * PAN-7108 (WI-18): the Ticket status project-settings control.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { TicketStatusOwnerSetting } from '../TicketStatusOwnerSetting';
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

let fetchControl: ReturnType<typeof installStrictFetchMock>;
let value: 'overdeck' | 'tracker';
let tracker: 'jira' | 'linear' | 'rally' | null;
let postFails: boolean;
let issuesOnGitHub: string | undefined;

function renderSetting() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TicketStatusOwnerSetting projectKey="acme" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  value = 'overdeck';
  tracker = 'jira';
  postFails = false;
  issuesOnGitHub = undefined;
  vi.mocked(toast.error).mockClear();
  fetchControl = installStrictFetchMock(({ method, url, init }) => {
    if (method === 'GET' && url === '/api/projects/acme/status-owner') {
      return Response.json({ value, tracker, ...(issuesOnGitHub ? { issuesOnGitHub } : {}) });
    }
    if (method === 'POST' && url === '/api/projects/acme/status-owner') {
      if (postFails) return Response.json({ error: 'GitHub project' }, { status: 409 });
      value = (JSON.parse(String(init?.body)) as { value: 'overdeck' | 'tracker' }).value;
      return Response.json({ value, tracker });
    }
    if (method === 'POST' && url.endsWith('/api/dashboard/session')) {
      return Response.json({ csrfToken: 'test-csrf-token' });
    }
    return undefined;
  });
});

afterEach(async () => {
  await fetchControl.assertNoUnexpectedRequests();
});

describe('TicketStatusOwnerSetting', () => {
  it('says what the choice changes when the issues are read from GitHub (PAN-7293)', async () => {
    tracker = 'linear';
    issuesOnGitHub = 'acme/app';
    renderSetting();
    expect(await screen.findByText(/reads this project's issues from GitHub \(acme\/app\)\. Choose Linear only if the tickets are there/)).toBeInTheDocument();
  });

  it('ac1: shows Overdeck and the tracker name, with the current owner pressed', async () => {
    renderSetting();

    const overdeckButton = await screen.findByRole('button', { name: 'Ticket status: Overdeck' });
    const jiraButton = await screen.findByRole('button', { name: 'Ticket status: Jira' });
    expect(overdeckButton).toHaveAttribute('aria-pressed', 'true');
    expect(jiraButton).toHaveAttribute('aria-pressed', 'false');
  });

  it('ac2: shows the clicked option as pressed at once and sends a POST', async () => {
    renderSetting();
    const jiraButton = await screen.findByRole('button', { name: 'Ticket status: Jira' });

    jiraButton.click();

    await waitFor(() => expect(jiraButton).toHaveAttribute('aria-pressed', 'true'));
    await waitFor(() => expect(fetchControl.fetchMock).toHaveBeenCalledWith(
      '/api/projects/acme/status-owner',
      expect.objectContaining({ method: 'POST' }),
    ));
  });

  it('ac2: restores the old option and shows an error toast when the POST fails', async () => {
    postFails = true;
    renderSetting();
    const jiraButton = await screen.findByRole('button', { name: 'Ticket status: Jira' });

    jiraButton.click();

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(jiraButton).toHaveAttribute('aria-pressed', 'false');
    const overdeckButton = screen.getByRole('button', { name: 'Ticket status: Overdeck' });
    expect(overdeckButton).toHaveAttribute('aria-pressed', 'true');
  });

  it('ac3: renders the reason and no buttons when issues live on GitHub', async () => {
    tracker = null;
    renderSetting();

    expect(await screen.findByText('Issues live on GitHub or GitLab, so Overdeck keeps their status.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Ticket status:/ })).toBeNull();
  });

  // Review blocker (non-blocking advisory): a 500 must never render as "Issues
  // live on GitHub or GitLab" — that silently hides a real failure.
  it('shows a load error, not the GitHub/GitLab reason, when the GET fails with a server error', async () => {
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/projects/acme/status-owner') {
        return Response.json({ error: 'boom' }, { status: 500 });
      }
      return undefined;
    });
    renderSetting();

    expect(await screen.findByText('Could not load this setting.')).toBeInTheDocument();
    expect(screen.queryByText('Issues live on GitHub or GitLab, so Overdeck keeps their status.')).toBeNull();
    expect(screen.queryByRole('button', { name: /Ticket status:/ })).toBeNull();
  });
});
