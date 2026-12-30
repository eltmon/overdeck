/**
 * The last step (PAN-8059): every way to add a project shows what the project
 * still needs, and Done writes the checks the person accepted.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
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
import type { ProjectSetupGaps, ResolvedProjectIntent } from '../projectCreateTypes.js';

const TRACKER = 'This project names no issue tracker.';
const CHECKS = 'package.json has no typecheck or lint script.';
const GAPS: ProjectSetupGaps = {
  tracker: TRACKER,
  gates: { message: CHECKS, fitting: [{ name: 'test', command: 'npm run test' }] },
};
const FOLDER = '/home/op/suite';
const REPOS = ['api', 'docs', 'web'].map((name) => ({ name, path: `${FOLDER}/${name}` }));

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

const intent = (mode: 'clone' | 'existing' | 'new', path: string): ResolvedProjectIntent => ({
  mode,
  key: 'widget',
  name: 'widget',
  path,
  parentDir: '/home/op/Projects',
  homeDir: '/home/op',
  cloneUrl: null,
  provider: null,
  repoSlug: null,
  defaultBranch: 'main',
  remoteChecked: false,
  isGitRepository: path !== FOLDER,
  gitRoot: null,
  proposedIssuePrefix: 'WIDGET',
  wouldClone: mode === 'clone',
  wouldGitInit: mode === 'new',
  willCreateMainWorkspace: true,
  registeredKeyAtPath: null,
  findings: [],
  notices: [],
  nestedRepositories: path === FOLDER ? REPOS : [],
});

/** What each project's create answers with, by key, and the finish-setup answers in order. */
function routeFetch(gaps: Record<string, ProjectSetupGaps | undefined>, finishAnswers: Response[] = []): void {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as { mode: 'clone' | 'existing' | 'new'; path?: string }) : null;
    const path = body?.path ?? '/home/op/Projects/widget';
    const key = path.split('/').pop()!;
    const result = { key, name: key, path, setupGaps: gaps[key] };
    if (url === '/api/projects/suggestions') {
      return Promise.resolve(json({
        root: '/home/op/Projects',
        homeDir: '/home/op',
        repositories: [{ name: 'widget', path: '/home/op/Projects/widget' }],
      }));
    }
    if (url === '/api/registered-projects') return Promise.resolve(json([{ key: 'other' }]));
    if (url === '/api/projects/resolve') return Promise.resolve(json(intent(body!.mode, path)));
    if (url === '/api/projects') {
      return Promise.resolve(body!.mode === 'clone' ? json({ jobId: 'job-1' }, 202) : json(result));
    }
    if (url === '/api/projects/create-jobs/job-1') {
      return Promise.resolve(json({ status: 'done', phase: 'done', percent: 100, result }));
    }
    if (url.endsWith('/finish-setup')) return Promise.resolve(finishAnswers.shift() ?? json(result));
    if (url.startsWith('/api/fs/list-dirs')) return Promise.resolve(json({ path: '/home/op', parent: null, entries: [] }));
    return Promise.resolve(json({}));
  });
}

function open(initialMode?: AddProjectMode, variant: 'modal' | 'page' = 'modal') {
  const onCreated = vi.fn();
  const onCancel = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AddProjectDialog variant={variant} initialMode={initialMode} onCreated={onCreated} onCancel={onCancel} />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), onCreated, onCancel };
}

type User = ReturnType<typeof userEvent.setup>;

async function submitForm(user: User, field: string, value: string, button: string) {
  await user.type(screen.getByLabelText(field), value);
  await waitFor(() => expect(screen.getByRole('button', { name: button })).toBeEnabled());
  await user.click(screen.getByRole('button', { name: button }));
}

async function openFolder(user: User, folder: string) {
  await user.type(screen.getByLabelText('Folder'), folder);
  await user.click(screen.getByRole('button', { name: 'Continue' }));
}

async function addSuggestion(user: User) {
  await user.click(await screen.findByRole('button', { name: 'Add widget' }));
}

const finishCalls = () =>
  fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/finish-setup'))
    .map(([url, init]) => ({ url, body: JSON.parse(String((init as RequestInit).body)) }));

const entry = (name: string) => screen.findByRole('region', { name });
const box = (within_: HTMLElement) => within(within_).getByRole('checkbox', { name: 'Use the checks this project has' });
const done = () => screen.getByRole('button', { name: 'Done' });

beforeEach(() => {
  fetchMock.mockReset();
  sessionStorage.clear();
  window.history.replaceState({}, '', '/');
});

afterEach(() => vi.clearAllMocks());

describe('Add-project setup step', () => {
  it.each<[string, AddProjectMode | undefined, (user: User) => Promise<void>]>([
    ['a finished clone', 'clone', (user) => submitForm(user, 'Repository URL', 'acme/widget', 'Clone repository')],
    ['a new project', 'new', (user) => submitForm(user, 'Project name', 'widget', 'Create project')],
    ['an existing folder', 'existing', async (user) => {
      await openFolder(user, '/home/op/Projects/widget');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Add project' })).toBeEnabled());
      await user.click(screen.getByRole('button', { name: 'Add project' }));
    }],
    ['a suggestion', undefined, addSuggestion],
  ])('shows what is missing after %s and reports the project only after Done', async (_name, mode, add) => {
    routeFetch({ widget: GAPS });
    const { user, onCreated } = open(mode);
    await add(user);

    const widget = await entry('widget');
    expect(within(widget).getByText(TRACKER)).toBeInTheDocument();
    expect(within(widget).getByText(CHECKS)).toBeInTheDocument();
    expect(within(widget).getByText('npm run test')).toBeInTheDocument();
    expect(box(widget)).toBeChecked();
    expect(onCreated).not.toHaveBeenCalled();

    await user.click(done());

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ key: 'widget', path: '/home/op/Projects/widget' }));
    expect(finishCalls()).toEqual([
      { url: '/api/projects/widget/finish-setup', body: { expectedPath: '/home/op/Projects/widget', scriptGates: true } },
    ]);
  });

  it('closing the step reports the project once and writes nothing', async () => {
    routeFetch({ widget: GAPS });
    const { user, onCreated, onCancel } = open();
    await addSuggestion(user);
    await entry('widget');

    await user.keyboard('{Escape}');

    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(finishCalls()).toEqual([]);
  });

  it('an unticked box writes nothing', async () => {
    routeFetch({ widget: GAPS });
    const { user, onCreated } = open(undefined, 'page');
    await addSuggestion(user);

    await user.click(box(await entry('widget')));
    await user.click(done());

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(finishCalls()).toEqual([]);
  });

  it('offers no box when no check fits', async () => {
    routeFetch({ widget: { tracker: null, gates: { message: CHECKS, fitting: [] } } });
    const { user, onCreated } = open();
    await addSuggestion(user);

    expect(within(await entry('widget')).getByText(CHECKS)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await user.click(done());

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(finishCalls()).toEqual([]);
  });

  it('a batch has one entry per project with gaps, and a retry repeats only the failed one', async () => {
    routeFetch({ api: GAPS, web: GAPS }, [json({}), json({ error: 'projects.yaml is locked.' }, 500)]);
    const { user, onCreated } = open('existing');
    await openFolder(user, FOLDER);
    await user.click(await screen.findByRole('button', { name: 'Add 3 projects' }));

    await entry('api');
    expect(screen.getAllByRole('region').map((region) => within(region).getByRole('heading').textContent)).toEqual(['api', 'web']);
    await user.click(done());

    const web = await entry('web');
    expect(await within(web).findByRole('alert')).toHaveTextContent('projects.yaml is locked.');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(onCreated).not.toHaveBeenCalled();

    await user.click(done());

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ key: 'web' }));
    expect(finishCalls().map((call) => call.url)).toEqual([
      '/api/projects/api/finish-setup',
      '/api/projects/web/finish-setup',
      '/api/projects/web/finish-setup',
    ]);
  });

  it('after a failure the box can be unticked to go on without the checks', async () => {
    routeFetch({ widget: GAPS }, [json({ error: 'projects.yaml is locked.' }, 500)]);
    const { user, onCreated } = open();
    await addSuggestion(user);
    const widget = await entry('widget');
    await user.click(done());
    await screen.findByRole('alert');

    await user.click(box(widget));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(done());

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(finishCalls()).toHaveLength(1);
  });

  it('a project without gaps closes the dialog as before', async () => {
    routeFetch({});
    const { user, onCreated } = open();
    await addSuggestion(user);

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });
});
