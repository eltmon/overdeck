/**
 * PAN-5540 WI-7: the add packs dialog — sequential previews, the trust step,
 * sequential adds with the previewed commit, and the exists / commit-changed
 * answers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

import { AddPacksDialog } from './AddPacksDialog';
import type { PackPreviewDto } from './availablePacks';

const COMMITS: Record<string, string> = { remotion: '1'.repeat(40), hyperframes: '2'.repeat(40) };

function preview(id: string, commit = COMMITS[id] ?? '9'.repeat(40)): PackPreviewDto {
  return {
    id,
    url: `https://github.com/eltmon/${id}`,
    ref: 'e'.repeat(40),
    commit,
    adapter: 'plain',
    pluginRoot: null,
    author: `${id} makers`,
    license: 'MIT',
    harnesses: ['Claude Code', 'Codex'],
    skills: [
      { name: `${id}-rules`, description: 'Rules', optIn: false },
      { name: `${id}-setup`, description: 'Setup', optIn: true },
    ],
    excluded: [],
    notApplied: ['executables (4)'],
    executables: ['a.sh', 'b.sh', 'c.sh', 'd.sh'],
    mcpServers: [{ name: 'docs', url: 'https://docs.example/mcp' }],
    disclosure: `${id} talks to nobody.`,
  };
}

interface Answer {
  status: number;
  body: unknown;
}

type Handler = (id: string, body: Record<string, unknown>) => Answer | Promise<Answer>;

let calls: Array<{ url: string; body: Record<string, unknown> }>;
let onPreview: Handler;
let onAdd: Handler;

beforeEach(() => {
  calls = [];
  onPreview = id => ({ status: 200, body: { preview: preview(id) } });
  onAdd = (id, body) => ({ status: 201, body: { added: true, preview: preview(id, String(body.commit)) } });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url, body });
    if (url === '/api/registered-projects') {
      return { ok: true, status: 200, json: async () => [{ key: 'demo', name: 'Demo app', path: '/p/demo' }, { key: 'other', path: '/p/other' }] };
    }
    const handler = url === '/api/skills/packs/preview' ? onPreview : url === '/api/skills/packs' ? onAdd : null;
    if (!handler) return { ok: true, status: 200, json: async () => ({}) };
    const answer = await handler(String(body.id), body);
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.body };
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderDialog(packIds: string[], onClose = vi.fn(), onAdded = vi.fn(), projectKey?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  render(
    <QueryClientProvider client={client}>
      <AddPacksDialog title="Add the video packs" packIds={packIds} projectKey={projectKey} onClose={onClose} onAdded={onAdded} />
    </QueryClientProvider>,
  );
  return { invalidate, onAdded };
}

const row = (id: string) => {
  const element = document.querySelector(`[data-add-pack="${id}"]`);
  if (!(element instanceof HTMLElement)) throw new Error(`row ${id} not rendered`);
  return element;
};

const urls = () => calls.map(call => `${call.url} ${String(call.body.id)}`);

describe('AddPacksDialog', () => {
  it('previews packs one at a time in order and shows each preview', async () => {
    let releaseFirst!: () => void;
    onPreview = id =>
      id === 'remotion'
        ? new Promise(resolve => { releaseFirst = () => resolve({ status: 200, body: { preview: preview(id) } }); })
        : { status: 200, body: { preview: preview(id) } };
    renderDialog(['remotion', 'hyperframes']);

    expect(screen.getByRole('dialog', { name: 'Add the video packs' })).toBeTruthy();
    await waitFor(() => expect(urls()).toEqual(['/api/skills/packs/preview remotion']));
    const trust = screen.getByRole('button', { name: /Trust and add/ }) as HTMLButtonElement;
    expect(trust.disabled).toBe(true);
    expect(within(row('remotion')).getByText('Fetching…')).toBeTruthy();
    // PAN-5682: a pack that has not started yet waits; it does not claim to be fetching.
    expect(within(row('hyperframes')).getByText('Waiting…')).toBeTruthy();
    expect(within(row('hyperframes')).queryByText('Fetching…')).toBeNull();

    releaseFirst();
    await waitFor(() => expect(urls()).toEqual(['/api/skills/packs/preview remotion', '/api/skills/packs/preview hyperframes']));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Trust and add 2 packs' }) as HTMLButtonElement).disabled).toBe(false));

    for (const id of ['remotion', 'hyperframes']) {
      const text = row(id).textContent ?? '';
      expect(text).toContain(`Maker${id} makers`);
      expect(text).toContain('LicenseMIT');
      expect(text).toContain('Works inClaude Code, Codex. Other harnesses load no packs.');
      expect(text).toContain(`(${COMMITS[id]!.slice(0, 7)})`);
      expect(text).toContain(`${id}-setup`);
      expect(text).toContain('a.sh, b.sh, c.sh, …');
      expect(text).toContain('docs (https://docs.example/mcp)');
      expect(text).toContain('Not applied');
      expect(text).toContain(`${id} talks to nobody.`);
    }
  });

  it('counts the seconds of a slow fetch and explains it after 10 seconds (PAN-5682)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      onPreview = () => new Promise(() => {});
      renderDialog(['openmontage']);
      // vi.waitFor polls on real timers; Testing Library's waitFor would poll on the faked setInterval.
      await vi.waitFor(() => expect(urls()).toEqual(['/api/skills/packs/preview openmontage']));
      const elapsed = () => row('openmontage').querySelector('[data-fetch-elapsed]')?.textContent ?? '';
      expect(elapsed()).toBe('0s');

      act(() => { vi.advanceTimersByTime(4000); });
      expect(elapsed()).toBe('4s');

      act(() => { vi.advanceTimersByTime(8000); });
      expect(elapsed()).toBe('12s · the first fetch of a pack clones its repo');
    } finally {
      vi.useRealTimers();
    }
  });

  it('adds each previewed pack with its previewed commit after the trust step', async () => {
    const { invalidate, onAdded } = renderDialog(['remotion', 'hyperframes']);
    const trust = await screen.findByRole('button', { name: 'Trust and add 2 packs' });
    await waitFor(() => expect((trust as HTMLButtonElement).disabled).toBe(false));
    expect(calls.filter(call => call.url === '/api/skills/packs')).toHaveLength(0);

    fireEvent.click(trust);

    await waitFor(() => expect(screen.getByText('Added 2 packs.')).toBeTruthy());
    expect(calls.filter(call => call.url === '/api/skills/packs').map(call => JSON.stringify(call.body))).toEqual([
      `{"id":"remotion","commit":"${COMMITS.remotion}"}`,
      `{"id":"hyperframes","commit":"${COMMITS.hyperframes}"}`,
    ]);
    expect(within(row('remotion')).getByText('added')).toBeTruthy();
    expect(onAdded).toHaveBeenCalledWith(['remotion', 'hyperframes']);
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual(
      expect.arrayContaining([['skill-overrides'], ['skill-packs-available'], ['new-conversation-skills']]),
    );
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Trust and add/ })).toBeNull();
  });

  it('skips a pack that is already added and counts only the others', async () => {
    onPreview = id =>
      id === 'remotion'
        ? { status: 409, body: { error: 'pack remotion is already registered', code: 'exists' } }
        : { status: 200, body: { preview: preview(id) } };
    renderDialog(['remotion', 'hyperframes']);

    await waitFor(() => expect(within(row('remotion')).getByText('already added')).toBeTruthy());
    const trust = await screen.findByRole('button', { name: 'Trust and add 1 pack' });
    await waitFor(() => expect((trust as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(trust);

    await waitFor(() => expect(screen.getByText('Added 1 pack.')).toBeTruthy());
    expect(calls.filter(call => call.url === '/api/skills/packs').map(call => call.body.id)).toEqual(['hyperframes']);
  });

  it('previews a pack again when its commit changed, and lets the operator trust the new commit', async () => {
    const moved = '3'.repeat(40);
    let previews = 0;
    onPreview = id => {
      previews += 1;
      return { status: 200, body: { preview: preview(id, previews === 1 ? COMMITS.remotion : moved) } };
    };
    onAdd = (id, body) =>
      body.commit === moved
        ? { status: 201, body: { added: true, preview: preview(id, moved) } }
        : { status: 409, body: { error: 'pack remotion now resolves to 3333333', code: 'commit-changed' } };
    renderDialog(['remotion']);

    const trust = await screen.findByRole('button', { name: 'Trust and add 1 pack' });
    await waitFor(() => expect((trust as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(trust);

    await waitFor(() => expect(within(row('remotion')).getByText('The pack changed since the preview.')).toBeTruthy());
    await waitFor(() => expect(row('remotion').textContent).toContain('(3333333)'));
    expect(urls()).toEqual([
      '/api/skills/packs/preview remotion',
      '/api/skills/packs remotion',
      '/api/skills/packs/preview remotion',
    ]);
    expect(screen.queryByText(/^Added/)).toBeNull();

    const again = screen.getByRole('button', { name: 'Trust and add 1 pack' }) as HTMLButtonElement;
    await waitFor(() => expect(again.disabled).toBe(false));
    fireEvent.click(again);
    await waitFor(() => expect(screen.getByText('Added 1 pack.')).toBeTruthy());
    expect(calls.at(-1)?.body).toEqual({ id: 'remotion', commit: moved });
  });

  it('marks a failed preview and retries it', async () => {
    let fail = true;
    onPreview = id =>
      fail ? { status: 502, body: { error: 'fatal: could not read', code: 'git' } } : { status: 200, body: { preview: preview(id) } };
    renderDialog(['remotion']);

    await waitFor(() => expect(within(row('remotion')).getByText('preview failed')).toBeTruthy());
    expect(row('remotion').textContent).toContain('fatal: could not read');
    expect((screen.getByRole('button', { name: 'Trust and add 0 packs' }) as HTMLButtonElement).disabled).toBe(true);

    fail = false;
    fireEvent.click(within(row('remotion')).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Trust and add 1 pack' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('keeps going after a failed add and retries that add', async () => {
    let busy = true;
    onAdd = (id, body) =>
      id === 'remotion' && busy
        ? { status: 409, body: { error: 'pack remotion is already being fetched or added', code: 'busy' } }
        : { status: 201, body: { added: true, preview: preview(id, String(body.commit)) } };
    renderDialog(['remotion', 'hyperframes']);

    const trust = await screen.findByRole('button', { name: 'Trust and add 2 packs' });
    await waitFor(() => expect((trust as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(trust);

    await waitFor(() => expect(screen.getByText('Added 1 pack.')).toBeTruthy());
    expect(within(row('remotion')).getByText('add failed')).toBeTruthy();
    expect(within(row('hyperframes')).getByText('added')).toBeTruthy();

    busy = false;
    fireEvent.click(within(row('remotion')).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText('Added 2 packs.')).toBeTruthy());
    expect(calls.filter(call => call.url === '/api/skills/packs').map(call => call.body.id)).toEqual(['remotion', 'hyperframes', 'remotion']);
  });

  it('asks for the key of an added pack that needs one, and not before the add (PAN-7837)', async () => {
    const apiKey = { label: 'Stitch API key', getKeyUrl: 'https://stitch.withgoogle.com', saved: false };
    onPreview = id => ({ status: 200, body: { preview: { ...preview(id), apiKey } } });
    onAdd = id => ({ status: 201, body: { added: true, preview: { ...preview(id), apiKey } } });
    renderDialog(['remotion']);
    const trust = await screen.findByRole('button', { name: 'Trust and add 1 pack' });
    expect(screen.queryByTestId('pack-api-key')).toBeNull();
    fireEvent.click(trust);
    expect((await screen.findByTestId('pack-api-key')).textContent).toContain('Key needed');
  });
});

describe('skills from npm packages (PAN-7837)', () => {
  const FRONTEND = ['stitch', 'vite', 'motion', 'tanstack'];
  const HASH = '7'.repeat(40);
  const npmPreview = (project: string, extra: Partial<PackPreviewDto> = {}): PackPreviewDto => ({
    ...preview('tanstack', HASH),
    url: 'npm:@tanstack/*',
    ref: 'installed',
    adapter: 'npm-packages',
    packages: {
      project,
      loaded: [
        { name: '@tanstack/react-router', version: '1.172.1', license: 'MIT', skills: ['react-router-state', 'react-router-ssr'] },
        { name: '@tanstack/react-table', version: '9.3.8', license: 'MIT', skills: ['react-table-state'] },
      ],
      broughtAlong: [{ name: '@tanstack/router-core', version: '1.170.0', license: 'MIT' }],
      withoutSkills: ['query', 'form', 'virtual'].map(name => ({ name: `@tanstack/react-${name}`, version: '5.0.0', license: 'MIT' })),
      refused: [],
    },
    ...extra,
  });
  const npmAnswer: Handler = (id, body) =>
    id !== 'tanstack' ? { status: 200, body: { preview: preview(id) } }
      : body.project ? { status: 200, body: { preview: npmPreview(String(body.project)) } }
        : { status: 422, body: { error: 'name a project', code: 'project-needed' } };
  const adds = () => calls.filter(call => call.url === '/api/skills/packs').map(call => call.body);

  it('asks for the project in one dialog for the frontend group, and previews after the choice', async () => {
    onPreview = npmAnswer;
    onAdd = (id, body) => ({ status: 201, body: { added: true, preview: id === 'tanstack' ? npmPreview(String(body.project)) : preview(id) } });
    renderDialog(FRONTEND);
    await screen.findByRole('button', { name: 'Trust and add 3 packs' });
    expect(within(row('tanstack')).getByText('choose a project')).toBeTruthy();
    expect(within(row('vite')).queryByRole('combobox')).toBeNull();

    const choice = within(row('tanstack')).getByRole('combobox', { name: /npm packages. Project:/ });
    await within(row('tanstack')).findByRole('option', { name: 'Demo app' });
    fireEvent.change(choice, { target: { value: 'demo' } });
    const trust = await screen.findByRole('button', { name: 'Trust and add 4 packs' });
    await waitFor(() => expect((trust as HTMLButtonElement).disabled).toBe(false));

    const text = row('tanstack').textContent ?? '';
    expect(text).toContain('Projectdemo');
    expect(text).toContain('@tanstack/react-router 1.172.1, MIT, 2 skills');
    expect(text).toContain('@tanstack/react-table 9.3.8, MIT, 1 skill');
    expect(text).toContain('Found, not loaded@tanstack/router-core 1.170.0, MIT');
    expect(text).toContain('No skills by the makers@tanstack/react-query, @tanstack/react-form, @tanstack/react-virtual');

    fireEvent.click(trust);
    await screen.findByText('Added 4 packs.');
    expect(adds().at(-1)).toEqual({ id: 'tanstack', commit: HASH, project: 'demo' });
    expect(adds()[0]).toEqual({ id: 'stitch', commit: '9'.repeat(40) });
  });

  it('adds the other three when tanstack has no project or fails', async () => {
    onPreview = (id, body) => (id === 'tanstack' && body.project ? { status: 422, body: { error: 'demo names no @tanstack package that ships skills', code: 'no-packages' } } : npmAnswer(id, body));
    renderDialog(FRONTEND);
    await screen.findByRole('button', { name: 'Trust and add 3 packs' });
    await within(row('tanstack')).findByRole('option', { name: 'other' });
    fireEvent.change(within(row('tanstack')).getByRole('combobox'), { target: { value: 'other' } });
    await within(row('tanstack')).findByText(/ships skills/);
    // Another project can still be chosen after the failure.
    expect((within(row('tanstack')).getByRole('combobox') as HTMLSelectElement).value).toBe('other');
    fireEvent.click(screen.getByRole('button', { name: 'Trust and add 3 packs' }));
    await screen.findByText('Added 3 packs.');
    expect(adds().map(body => body.id)).toEqual(['stitch', 'vite', 'motion']);
  });

  it('uses the given project without asking, and names what changed', async () => {
    onPreview = (_id, body) => ({ status: 200, body: { preview: npmPreview(String(body.project), { diff: { added: ['react-table-state'], removed: [], changed: ['react-router-ssr'] } }) } });
    renderDialog(['tanstack'], vi.fn(), vi.fn(), 'demo');
    await screen.findByRole('button', { name: 'Trust and add 1 pack' });
    expect(calls[0]!.body).toEqual({ id: 'tanstack', project: 'demo' });
    expect(within(row('tanstack')).queryByRole('combobox')).toBeNull();
    expect(row('tanstack').textContent).toContain('added: react-table-state');
    expect(row('tanstack').textContent).toContain('changed: react-router-ssr');
    expect(row('tanstack').textContent).not.toContain('removed:');
  });
});
