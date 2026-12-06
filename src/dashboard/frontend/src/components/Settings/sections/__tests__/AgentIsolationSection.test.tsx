/**
 * PAN-6196: Settings → Security → Agent isolation edits `agents.isolation` through
 * the dedicated settings door.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installStrictFetchMock } from '../../../../test-utils/strictFetchMock';
import { AgentIsolationSection } from '../AgentIsolationSection';

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

function renderSection() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AgentIsolationSection />
    </QueryClientProvider>,
  );
}

const BASE_VIEW = {
  enabled: false,
  allow_docker: true,
  allow_write: ['~/data'],
  sources: { enabled: 'default' as const, allow_docker: 'config' as const, allow_write: 'config' as const },
  ignored_allow_write: [],
  config_path: '/home/op/.overdeck/config.yaml',
};

describe('AgentIsolationSection (PAN-6196)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it('renders switch states, the textarea text and source labels', async () => {
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/agent-isolation/settings') return Response.json(BASE_VIEW);
      return undefined;
    });

    renderSection();

    await waitFor(() => expect(screen.getByTestId('agent-isolation-allow-write-input')).toHaveValue('~/data'));
    expect(screen.getByRole('switch', { name: 'Isolate pipeline agents' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('switch', { name: 'Allow the Docker socket' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('agent-isolation-allow-write-input')).toHaveValue('~/data');
    expect(screen.getByTestId('agent-isolation-source-enabled')).toHaveTextContent('Code default (not set in config.yaml)');
    expect(screen.getByTestId('agent-isolation-source-allow_docker')).toHaveTextContent('From config.yaml');
    expect(screen.getByTestId('agent-isolation-source-allow_write')).toHaveTextContent('From config.yaml');
  });

  it('disables the switches until the initial GET resolves', async () => {
    let resolveGet: (value: Response) => void = () => {};
    const getPromise = new Promise<Response>((resolve) => { resolveGet = resolve; });
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/agent-isolation/settings') return getPromise;
      return undefined;
    });

    renderSection();
    expect(screen.getByRole('switch', { name: 'Isolate pipeline agents' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('switch', { name: 'Allow the Docker socket' })).toHaveAttribute('aria-disabled', 'true');

    resolveGet(Response.json(BASE_VIEW));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Isolate pipeline agents' })).toHaveAttribute('aria-disabled', 'false'));
  });

  it('clicking Isolate pipeline agents sends PUT with { enabled: true }', async () => {
    const { fetchMock } = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/agent-isolation/settings') return Response.json(BASE_VIEW);
      if (method === 'PUT' && url === '/api/agent-isolation/settings') return Response.json({ ...BASE_VIEW, enabled: true });
      return undefined;
    });

    renderSection();
    await waitFor(() => expect(screen.getByTestId('agent-isolation-allow-write-input')).toHaveValue('~/data'));
    fireEvent.click(screen.getByRole('switch', { name: 'Isolate pipeline agents' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agent-isolation/settings', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ enabled: true }),
    })));
  });

  it('blurring the textarea after editing it sends { allow_write: [...] }', async () => {
    const { fetchMock } = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/agent-isolation/settings') return Response.json(BASE_VIEW);
      if (method === 'PUT' && url === '/api/agent-isolation/settings') return Response.json({ ...BASE_VIEW, allow_write: ['~/data', '/srv/cache'] });
      return undefined;
    });

    renderSection();
    const textarea = await screen.findByTestId('agent-isolation-allow-write-input');
    fireEvent.change(textarea, { target: { value: '~/data\n/srv/cache' } });
    fireEvent.blur(textarea);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agent-isolation/settings', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ allow_write: ['~/data', '/srv/cache'] }),
    })));
  });

  it('renders a 400 PUT error in agent-isolation-error', async () => {
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/agent-isolation/settings') return Response.json(BASE_VIEW);
      if (method === 'PUT' && url === '/api/agent-isolation/settings') {
        return Response.json({ error: 'allow_write must be a list of paths' }, { status: 400 });
      }
      return undefined;
    });

    renderSection();
    await waitFor(() => expect(screen.getByTestId('agent-isolation-allow-write-input')).toHaveValue('~/data'));
    fireEvent.click(screen.getByRole('switch', { name: 'Isolate pipeline agents' }));

    await waitFor(() => expect(screen.getByTestId('agent-isolation-error')).toHaveTextContent('allow_write must be a list of paths'));
  });

  it('renders a 422 GET error in agent-isolation-load-error', async () => {
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/agent-isolation/settings') {
        return Response.json({ error: 'config.yaml: agents.isolation must be a mapping' }, { status: 422 });
      }
      return undefined;
    });

    renderSection();

    await waitFor(() => expect(screen.getByTestId('agent-isolation-load-error')).toHaveTextContent(
      'Fix agents.isolation in ~/.overdeck/config.yaml: config.yaml: agents.isolation must be a mapping',
    ));
  });

  it('renders five Known limitations items', async () => {
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/agent-isolation/settings') return Response.json(BASE_VIEW);
      return undefined;
    });

    renderSection();

    await waitFor(() => expect(screen.getByTestId('agent-isolation-limitations').children).toHaveLength(5));
  });

  it('renders the docs link with the correct href', async () => {
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/agent-isolation/settings') return Response.json(BASE_VIEW);
      return undefined;
    });

    renderSection();

    await waitFor(() => expect(screen.getByTestId('agent-isolation-docs-link')).toHaveAttribute(
      'href',
      'https://overdeck.ai/configuration/agent-isolation#what-it-blocks-and-what-it-costs',
    ));
  });

  it('lists an ignored allow_write entry', async () => {
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/agent-isolation/settings') {
        return Response.json({ ...BASE_VIEW, ignored_allow_write: [{ entry: 'relative', reason: "ignoring relative path 'relative'" }] });
      }
      return undefined;
    });

    renderSection();

    await waitFor(() => expect(screen.getByTestId('agent-isolation-ignored')).toHaveTextContent("relative — ignoring relative path 'relative'"));
  });
});
