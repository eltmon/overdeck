/** PAN-8207 WI-3: Capabilities on the Agents page, against a server that answers like the real one. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DelegationTarget, RegistryView } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { DialogProvider } from '../../../DialogProvider';
import { DiscoverTags } from '../tags-discover';

const target = (more: Partial<DelegationTarget> = {}): DelegationTarget => ({
  id: 'env-desk/role:worker', kind: 'role', hostId: 'env-desk', hostLabel: 'desk', name: 'worker', description: 'Does one task.', descriptionOrigin: 'profile',
  tags: [{ tag: 'read-only', origins: ['operator'] }], revision: 1, reachability: 'reachable', grant: 'granted', selectable: true, unavailable: null, ...more,
});
const QA = target({
  id: 'env-laptop/mb_qa', kind: 'bot', hostId: 'env-laptop', hostLabel: 'laptop', name: 'Phone QA', description: 'Tests on phones.', descriptionOrigin: 'operator',
  tags: [{ tag: 'mobile-qa', origins: ['operator'] }, { tag: 'screenshots', origins: ['registry'] }], revision: 3,
});
const RESEARCH = target({
  id: 'a2a/agents.example.com/research', kind: 'a2a', hostId: 'agents.example.com', hostLabel: 'agents.example.com', name: 'agents.example.com/research', description: 'Finds papers.', descriptionOrigin: 'card',
  tags: [], grant: 'not-granted', selectable: false, unavailable: 'You have no grant to give it work.',
});
const REGISTRY: RegistryView = {
  url: 'https://registry.example.com/agents.json', approvedAt: '2026-12-31T12:00:00.000Z', revision: 1, importedAt: '2026-12-31T12:00:00.000Z', checkedAt: '2026-12-31T12:00:00.000Z', nextCheckAt: '2026-12-31T13:00:00.000Z',
  problem: null, issues: [{ code: 'unknown-target', name: 'Old name', message: 'Nothing here has this name or id.' }],
};

let targets: DelegationTarget[];
let mayEdit: boolean;
let registry: RegistryView | null;
let refuse: number | 'offline' | null;
let onPost: (path: string, body: Record<string, unknown>, method: string) => Response;
let posts: Array<[string, Record<string, unknown>]>;

beforeEach(() => {
  window.history.replaceState(null, '', '/agents?view=capabilities');
  targets = [RESEARCH, QA, target()];
  mayEdit = true;
  registry = null;
  refuse = null;
  posts = [];
  onPost = () => Response.json({ revision: 4 });
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (refuse === 'offline') throw new TypeError('Failed to fetch');
    if (refuse !== null) return Response.json({ error: 'secret bot' }, { status: refuse });
    const url = new URL(input, 'http://localhost');
    const path = url.pathname.replace('/api/agent-directory', '');
    if (init?.method !== undefined) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push([`${init.method} ${path}`, body]);
      return onPost(path, body, init.method);
    }
    if (path === '/registry') return Response.json({ registry });
    // Sections of their own, with their own tests (`serve-grants.test.tsx`, `owner-route.test.tsx`).
    if (path === '/serving' || path === '/vendors') return Response.json({ error: 'not here' }, { status: 403 });
    if (path === '/targets/history') {
      return Response.json({ changes: [{ at: '2026-12-31T12:00:00.000Z', revision: 3, origin: 'registry', author: { kind: 'registry', id: 'r', label: 'registry.example.com' }, before: { tags: ['old'], description: null }, after: { tags: ['screenshots'], description: null } }] });
    }
    return Response.json({ targets, mayEdit });
  }));
});
afterEach(() => {
  cleanup();
  toast.success.mockReset();
  vi.unstubAllGlobals();
});

let client: QueryClient;
const show = () => {
  client = new QueryClient();
  return render(<QueryClientProvider client={client}><DialogProvider><DiscoverTags /></DialogProvider></QueryClientProvider>);
};
const poll = () => act(async () => {
  await client.refetchQueries();
  await new Promise((resolve) => { setTimeout(resolve); });
});
const rowOf = async (name: string) => (await screen.findByRole('button', { name: new RegExp(`^${name}`) })).closest('li')!;
const names = () => [...document.querySelectorAll('[data-component="target-row"]')].map((row) => row.querySelector('button span span')!.textContent);
async function edit(name = 'Phone QA') {
  const row = within(await rowOf(name));
  fireEvent.click(row.getByRole('button', { name: new RegExp(`^${name}`) }));
  fireEvent.click(row.getByRole('button', { name: 'Edit tags' }));
  return row;
}

describe('discover.ac1: who can be given work', () => {
  it('shows a listed specialist without a grant, and why', async () => {
    show();
    const row = await rowOf('agents.example.com/research');
    expect(row).toHaveTextContent('You have no grant to give it work.');
    fireEvent.click(within(row).getByRole('button', { name: /research/ }));
    expect(row).toHaveTextContent('The agent says so itself. Nobody checked it.');
    expect(within(row).getByText('a2a/agents.example.com/research')).toBeInTheDocument();
  });

  it('filters by capability, computer and availability, and keeps the filter in the address', async () => {
    show();
    await rowOf('Phone QA');
    fireEvent.click(screen.getByLabelText('Can take work now'));
    expect(names()).toEqual(['Phone QA', 'worker']);
    fireEvent.change(screen.getByLabelText('Capability'), { target: { value: 'mobile-qa' } });
    expect(names()).toEqual(['Phone QA']);
    fireEvent.change(screen.getByLabelText('Computer'), { target: { value: 'env-desk' } });
    expect(screen.getByText('Nobody here fits this filter.')).toBeInTheDocument();
    expect(window.location.search).toBe('?view=capabilities&available=1&capability=mobile-qa&computer=env-desk');
  });

  it.each<[string, () => void, string]>([
    ['empty', () => { targets = []; mayEdit = false; }, 'There is nobody here that you can see.'],
    ['offline', () => { refuse = 'offline'; }, 'The agents could not be loaded.'],
    ['broken', () => { refuse = 500; }, 'The agents could not be loaded.'],
    ['private', () => { refuse = 403; }, 'This list is private.'],
  ])('says so when it is %s', async (_state, arrange, text) => {
    arrange();
    const { container } = show();
    expect(await screen.findByText(new RegExp(text))).toBeInTheDocument();
    expect(container).not.toHaveTextContent('secret bot');
  });

  it('keeps the list when a later read fails', async () => {
    show();
    await rowOf('Phone QA');
    refuse = 'offline';
    await poll();
    expect(screen.getByText(/This is how they were before/)).toBeInTheDocument();
    expect(names()).toHaveLength(3);
  });
});

describe('discover.ac2: only the operator changes tags, and never blindly', () => {
  it('saves the own tags only, and tells what came from the registry', async () => {
    show();
    const row = await edit();
    const input = row.getByLabelText(/Your tags/);
    expect(input).toHaveValue('mobile-qa');
    expect(input).toHaveFocus();
    expect(row.getByText(/From the registry: screenshots/)).toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'mobile-qa, iOS, ' } });
    fireEvent.click(row.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved.'));
    expect(posts).toEqual([['POST /targets/edit', { id: QA.id, revision: 3, tags: ['mobile-qa', 'iOS'], description: 'Tests on phones.' }]]);
    await waitFor(() => expect(row.getByRole('button', { name: 'Edit tags' })).toHaveFocus());
  });

  it('a stale editor learns what changed, keeps what was typed, and decides', async () => {
    show();
    const row = await edit();
    const input = row.getByLabelText(/Your tags/);
    fireEvent.change(input, { target: { value: 'ios' } });
    onPost = (_path, { revision }) => (revision === 5 ? Response.json({ revision: 6 }) : Response.json({ code: 'stale-revision', error: 'x', revision: 5 }, { status: 409 }));
    targets = [RESEARCH, { ...QA, revision: 5, tags: [{ tag: 'android', origins: ['operator'] }] }, target()];
    // The news of a poll alone does not make the save go through.
    await poll();
    fireEvent.click(row.getByRole('button', { name: 'Save' }));
    expect(await row.findByRole('alert')).toHaveTextContent('Your tags are now: android.');
    expect(input).toHaveValue('ios');

    fireEvent.click(row.getByRole('button', { name: 'Take the new one' }));
    expect(input).toHaveValue('android');
    fireEvent.change(input, { target: { value: 'android, ios' } });
    fireEvent.click(row.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(posts.map(([, { revision, tags }]) => [revision, tags])).toEqual([[3, ['ios']], [5, ['android', 'ios']]]);
  });

  it('shows why the server refused, and a filter or a closed row does not lose the draft', async () => {
    show();
    const row = await edit();
    fireEvent.change(row.getByLabelText(/Your tags/), { target: { value: 'write:github' } });
    onPost = () => Response.json({ code: 'reserved-tag', error: 'write:github is reserved.' }, { status: 400 });
    fireEvent.click(row.getByRole('button', { name: 'Save' }));
    expect(await row.findByRole('alert')).toHaveTextContent('write:github is reserved.');
    fireEvent.change(screen.getByLabelText('Capability'), { target: { value: 'read-only' } });
    expect(names()).toEqual(['Phone QA', 'worker']);
    const toggle = row.getByRole('button', { name: /^Phone QA/ });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(row.getByLabelText(/Your tags/)).toHaveValue('write:github');
  });

  it('shows who changed what', async () => {
    show();
    const row = within(await rowOf('Phone QA'));
    fireEvent.click(row.getByRole('button', { name: /^Phone QA/ }));
    fireEvent.click(row.getByRole('button', { name: 'History' }));
    expect(await row.findByText(/added screenshots; took away old/)).toHaveTextContent('registry.example.com');
  });

  it('offers a member neither the edit, the history nor the registry', async () => {
    mayEdit = false;
    targets = [QA];
    show();
    const row = within(await rowOf('Phone QA'));
    fireEvent.click(row.getByRole('button', { name: /^Phone QA/ }));
    expect(row.queryByRole('button', { name: /Edit tags|History/ })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Registry' })).toBeNull();
    expect(screen.getByLabelText('Capability')).toHaveTextContent('All capabilitiesmobile-qascreenshots');
  });
});

describe('the registry', () => {
  it('imports only what a preview showed', async () => {
    onPost = (path) => (path.endsWith('/preview')
      ? Response.json({ url: REGISTRY.url, digest: 'd', version: 7, changes: [{ targetId: QA.id, name: 'Phone QA', before: { tags: [], description: null }, after: { tags: ['gpu'], description: null } }], issues: REGISTRY.issues })
      : Response.json({ registry: REGISTRY }));
    show();
    fireEvent.change(await screen.findByLabelText('Address of the file'), { target: { value: REGISTRY.url } });
    fireEvent.click(screen.getByRole('button', { name: 'Show what it would change' }));
    const preview = await screen.findByRole('group', { name: 'Preview' });
    expect(preview).toHaveTextContent('An import would change 1 agent');
    expect(preview).toHaveTextContent('Phone QA: added gpu');
    expect(preview).toHaveTextContent('Old name: Nothing here has this name or id.');
    registry = REGISTRY;
    fireEvent.click(within(preview).getByRole('button', { name: 'Approve and import' }));
    expect(await screen.findByRole('button', { name: 'Look now' })).toBeInTheDocument();
    expect(posts.at(-1)).toEqual(['POST /registry/import', { url: REGISTRY.url, digest: 'd', version: 7 }]);
  });

  it('says why the last look failed, and asks before it stops', async () => {
    registry = { ...REGISTRY, problem: { code: 'http-error', message: 'The registry answered HTTP 503.', at: REGISTRY.checkedAt } };
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('The registry answered HTTP 503. The tags of the last import stay.');
    fireEvent.click(screen.getByRole('button', { name: 'Stop using it' }));
    onPost = () => { registry = null; return Response.json({ registry: null }); };
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stop and remove its tags' }));
    expect(await screen.findByLabelText('Address of the file')).toBeInTheDocument();
    expect(posts.map(([path]) => path)).toEqual(['DELETE /registry']);
  });
});
