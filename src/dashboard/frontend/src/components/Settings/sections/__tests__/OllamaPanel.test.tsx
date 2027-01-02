/** PAN-8471: Settings → Providers → Ollama, with fetch mocked. No test installs or downloads anything. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OllamaPanel, type OllamaSetup } from '../OllamaPanel';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({}) }));

const MISSING: OllamaSetup = {
  installed: false, downloadBytes: 1_757_318_934, reachable: false, version: null, models: [{ tag: 'gemma4:12b', present: false }],
};
const INSTALLED: OllamaSetup = { ...MISSING, installed: true, downloadBytes: null, reachable: true, version: '0.40.26' };
const AT = { trigger: 'button', startedAt: '2027-01-01T10:00:00.000Z' };
const FINISHED = { ...AT, finishedAt: '2027-01-01T10:05:00.000Z' };
const INSTALL_ROW = 'Ollama runs models on this computer';

let setup: OllamaSetup | null;
let jobs: Record<'ollama' | 'ollama-model', Record<string, unknown>>;
let client: QueryClient;
const fetchMock = vi.fn();

beforeEach(() => {
  setup = MISSING;
  jobs = { ollama: { state: 'idle' }, 'ollama-model': { state: 'idle' } };
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/prereqs/ollama') return setup ? Response.json(setup) : Response.json({}, { status: 500 });
    const status = (target: keyof typeof jobs) => ({ block: null, job: jobs[target] });
    if (url === '/api/prereqs/installs') {
      return Response.json({ starting: false, targets: { ollama: status('ollama'), 'ollama-model': status('ollama-model') } });
    }
    const target = url.replace('/api/prereqs/installs/', '') as keyof typeof jobs;
    if (init?.method !== 'POST' || !(target in jobs)) return Response.json({ error: 'unexpected' }, { status: 404 });
    jobs[target] = { ...AT, state: 'running', detail: null, missing: null };
    return Response.json(status(target), { status: 202 });
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderPanel() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><OllamaPanel /></QueryClientProvider>);
}
/** What the next poll does. */
const readJobs = () => client.invalidateQueries({ queryKey: ['setup-installs'] });
const posts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');

describe('OllamaPanel (PAN-8471)', () => {
  it('names the size and that no password is needed, and sends nothing before the click', async () => {
    renderPanel();
    expect(await screen.findByText(INSTALL_ROW)).toBeInTheDocument();
    expect(screen.getByText('1.8 GB download. No password needed.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Install' })).toBeInTheDocument();
    expect(screen.queryByText(/^Download /)).toBeNull();
    expect(posts()).toEqual([]);
  });

  it('a click installs, shows how much has arrived, and then offers the model', async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Install' }));
    await waitFor(() => expect(posts().map(([url]) => url)).toEqual(['/api/prereqs/installs/ollama']));
    jobs.ollama = { ...AT, state: 'running', detail: '412 MB of 1.8 GB', missing: null };
    await readJobs();
    expect(await screen.findByText('412 MB of 1.8 GB')).toBeInTheDocument();

    setup = INSTALLED;
    jobs.ollama = { ...FINISHED, state: 'succeeded' };
    await readJobs();
    expect(await screen.findByText('Download gemma4:12b')).toBeInTheDocument();
    expect(screen.getByText(/^About 8 GB\. For experiments: no local model/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull();
  });

  it('shows the reason of a failure and tries again', async () => {
    jobs.ollama = { ...FINISHED, state: 'failed', message: 'Overdeck could not get Ollama 0.40.26: HTTP 503' };
    renderPanel();
    expect(await screen.findByText('The install did not finish: Overdeck could not get Ollama 0.40.26: HTTP 503')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
  });

  it('downloads only the missing models, with one button and no name in the request', async () => {
    setup = { ...INSTALLED, models: [{ tag: 'one:7b', present: true }, { tag: 'two:12b', present: false }] };
    renderPanel();
    expect(await screen.findByText('Download two:12b')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]![0]).toBe('/api/prereqs/installs/ollama-model');
    expect((posts()[0]![1] as RequestInit).body).toBeUndefined();
    expect(await screen.findByText('Downloading…')).toBeInTheDocument();
  });

  it('says that a stopped Ollama is started, and shows when every model is there', async () => {
    setup = { ...INSTALLED, reachable: false };
    renderPanel();
    expect(await screen.findByText(/^Ollama is not running\. This starts it/)).toBeInTheDocument();
    setup = { ...INSTALLED, models: [{ tag: 'gemma4:12b', present: true }] };
    jobs['ollama-model'] = { ...FINISHED, state: 'succeeded' };
    await readJobs();
    expect(await screen.findByText('gemma4:12b is downloaded')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says when Ollama cannot be checked', async () => {
    setup = null;
    renderPanel();
    expect(await screen.findByText('Overdeck could not check Ollama (HTTP 500).')).toBeInTheDocument();
  });
});
