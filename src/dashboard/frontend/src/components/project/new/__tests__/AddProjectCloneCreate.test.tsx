/**
 * Plain Enter submits the clone URL and the create Name (PAN-4281 WI-7, FR-6),
 * but only once resolve has cleared the form.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../../../lib/wsTransport.js', () => ({
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'content-type': 'application/json' }),
}));

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/apiFetch.js', () => ({ fetchWithTimeout: fetchMock }));
vi.mock('../../../../lib/telemetry.js', () => ({ capture: vi.fn() }));

import { AddProjectDialog } from '../AddProjectDialog.js';
import type { AddProjectMode } from '../addProjectDialogStore.js';
import type { ResolvedProjectIntent } from '../projectCreateTypes.js';

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function intentFixture(overrides: Partial<ResolvedProjectIntent> = {}): ResolvedProjectIntent {
  return {
    mode: 'clone',
    key: 'widget',
    name: 'widget',
    path: '/home/op/Projects/widget',
    parentDir: '/home/op/Projects',
    homeDir: '/home/op',
    cloneUrl: 'https://github.com/acme/widget.git',
    provider: 'github',
    repoSlug: 'acme/widget',
    defaultBranch: 'main',
    remoteChecked: true,
    isGitRepository: true,
    gitRoot: null,
    proposedIssuePrefix: 'WIDGET',
    wouldClone: true,
    wouldGitInit: false,
    willCreateMainWorkspace: true,
    registeredKeyAtPath: null,
    findings: [],
    ...overrides,
  };
}

function routeFetch(intent: ResolvedProjectIntent): void {
  fetchMock.mockImplementation((url: string) => {
    if (url === '/api/projects/resolve') return Promise.resolve(json(intent));
    if (url === '/api/projects') {
      return Promise.resolve(json({ key: 'widget', name: 'widget', path: '/home/op/Projects/widget' }));
    }
    return Promise.resolve(json({}));
  });
}

function renderStep(initialMode: AddProjectMode, onCreated = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <AddProjectDialog variant="modal" initialMode={initialMode} onCreated={onCreated} onCancel={() => {}} />
    </QueryClientProvider>,
  );
  return { onCreated };
}

const creates = () => fetchMock.mock.calls.filter(([url]) => url === '/api/projects');

beforeEach(() => {
  fetchMock.mockReset();
  sessionStorage.clear();
  window.history.replaceState({}, '', '/');
});

afterEach(() => vi.clearAllMocks());

describe('Enter submits clone and create', () => {
  it('Enter in the clone URL submits when there are no findings', async () => {
    const user = userEvent.setup();
    routeFetch(intentFixture());
    const { onCreated } = renderStep('clone');

    const field = screen.getByLabelText('Repository URL');
    expect(field).toHaveFocus();
    await user.type(field, 'acme/widget');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clone repository' })).toBeEnabled());
    await user.keyboard('{Enter}');

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(creates()).toHaveLength(1);
  });

  it('Enter in the clone URL does nothing while findings exist', async () => {
    const user = userEvent.setup();
    routeFetch(
      intentFixture({
        findings: [{ field: 'url', code: 'url-invalid', message: 'Enter a GitHub or GitLab URL, or owner/repo.' }],
      }),
    );
    renderStep('clone');

    await user.type(screen.getByLabelText('Repository URL'), 'not a url');
    await screen.findByText('Enter a GitHub or GitLab URL, or owner/repo.');
    await user.keyboard('{Enter}');

    expect(creates()).toHaveLength(0);
  });

  it('Enter in the create name submits', async () => {
    const user = userEvent.setup();
    routeFetch(intentFixture({ mode: 'new', cloneUrl: null, wouldClone: false, wouldGitInit: true }));
    const { onCreated } = renderStep('new');

    const field = screen.getByLabelText('Project name');
    expect(field).toHaveFocus();
    await user.type(field, 'widget');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create project' })).toBeEnabled());
    await user.keyboard('{Enter}');

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(creates()).toHaveLength(1);
  });
});

describe('tickets repository (PAN-8091)', () => {
  const resolves = () => fetchMock.mock.calls
    .filter(([url]) => url === '/api/projects/resolve')
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);

  /** The server's answer for each finished value. */
  function answer(forValue: (issuesRepo: string) => Partial<ResolvedProjectIntent>): void {
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      if (url === '/api/projects') return Promise.resolve(json({ key: 'widget', name: 'widget', path: '/home/op/Projects/widget' }));
      const { issuesRepo } = JSON.parse(String(init?.body ?? '{}')) as { issuesRepo?: string };
      return Promise.resolve(json(intentFixture(issuesRepo ? forValue(issuesRepo) : {})));
    });
  }

  async function openField() {
    const user = userEvent.setup();
    const { onCreated } = renderStep('clone');
    await user.type(screen.getByLabelText('Repository URL'), 'acme/widget');
    await user.click(screen.getByRole('button', { name: 'Options' }));
    const add = screen.getByRole('button', { name: 'Clone repository' });
    await waitFor(() => expect(add).toBeEnabled());
    return { user, onCreated, add, field: screen.getByLabelText('Tickets repository') };
  }

  it('asks the server only for a finished value, and Enter does not add the project', async () => {
    answer((issuesRepo) => ({ issuesRepo }));
    const { user, onCreated, add, field } = await openField();
    const before = resolves().length;
    await user.type(field, 'acme/ticke');
    // Longer than the debounce, so a request per key would be here.
    await new Promise((done) => setTimeout(done, 400));
    expect(resolves()).toHaveLength(before);

    await user.type(field, 'ts{Enter}');
    await waitFor(() => expect(resolves().at(-1)).toMatchObject({ issuesRepo: 'acme/tickets' }));
    expect(creates()).toHaveLength(0);

    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String((creates()[0]![1] as RequestInit).body))).toMatchObject({ issuesRepo: 'acme/tickets' });
  });

  it('checks a typed value before Ctrl+Enter can add the project', async () => {
    answer((issuesRepo) => ({ issuesRepo }));
    const { user, field } = await openField();
    await user.type(field, 'acme/tickets');
    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(resolves().at(-1)).toMatchObject({ issuesRepo: 'acme/tickets' }));
    expect(creates()).toHaveLength(0);
  });

  it('opens Options with the refusal under the field and keeps the add button disabled', async () => {
    const message = 'GitHub shows no repository acme/typo to this computer. Check the name and your access. Nothing was saved.';
    answer(() => ({ findings: [{ field: 'issuesRepo', code: 'issues-repo-unreachable', message }] }));
    const { user, add, field } = await openField();
    await user.type(field, 'acme/typo');
    // Closing Options leaves the field, which finishes the value.
    await user.click(screen.getByRole('button', { name: 'Options' }));
    // The text is in the closed section for a moment before the refusal opens Options.
    const refusal = await screen.findByText(message);
    await waitFor(() => expect(refusal).toBeVisible());
    expect(screen.getByRole('button', { name: 'Options' })).toHaveAttribute('aria-expanded', 'true');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveValue('acme/typo');
    expect(add).toBeDisabled();
  });

  it('shows the warning for a public one, and the project can still be added', async () => {
    const message = 'acme/tickets is public. Everyone can read the tickets in it.';
    answer((issuesRepo) => ({ issuesRepo, notices: [{ code: 'issues-repo-public', message }] }));
    const { user, add, field } = await openField();
    await user.type(field, 'acme/tickets{Enter}');
    expect(await screen.findByText(message)).toBeVisible();
    await waitFor(() => expect(add).toBeEnabled());
  });

  it('is cleared with the other overrides, and is absent for Jira', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'down' }, 503)));
    answer((issuesRepo) => ({ issuesRepo }));
    const { user, field } = await openField();
    await user.type(field, 'acme/tickets{Enter}');
    await user.click(await screen.findByRole('button', { name: 'Reset to detected values' }));
    expect(field).toHaveValue('');
    await user.type(field, 'acme/tickets{Enter}');
    await user.selectOptions(screen.getByLabelText('Issue tracker'), 'jira');
    expect(screen.queryByLabelText('Tickets repository')).toBeNull();
    await waitFor(() => expect(resolves().at(-1)).toMatchObject({ tracker: 'jira' }));
    expect(resolves().at(-1)).not.toHaveProperty('issuesRepo');
    vi.unstubAllGlobals();
  });
});
