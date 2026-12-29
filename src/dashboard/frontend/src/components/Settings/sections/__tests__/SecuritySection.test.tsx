/**
 * PAN-4594: Settings → Security edits `security.semgrep` through the dedicated
 * settings door and drives the managed install button.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installStrictFetchMock } from '../../../../test-utils/strictFetchMock';
import { SecuritySection } from '../SecuritySection';

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

// It has its own test and its own request (PAN-7858).
vi.mock('../OutsideFoldersPanel', () => ({ OutsideFoldersPanel: () => null }));

function renderSection() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <SecuritySection />
    </QueryClientProvider>,
  );
  return { ...rendered, queryClient };
}

const BASE_VIEW = {
  enabled: true,
  mcp: false,
  edit_hook: false,
  tier: 'local' as const,
  gate: 'advisory' as const,
  severity: 'ERROR' as const,
  configs: ['p/default'],
  timeout_seconds: 300,
  pinnedVersion: '1.180.0',
  tokenConfigured: false,
  tokenSource: 'none' as const,
};

const PLATFORM_VIEW = { ...BASE_VIEW, tier: 'platform' as const, tokenConfigured: true, tokenSource: 'config' as const };

describe('SecuritySection (PAN-4594)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it('renders every security.semgrep value', async () => {
    const view = { ...BASE_VIEW, gate: 'blocking' as const, configs: ['p/default', 'rules/x.yml'] };
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(view);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') {
        return Response.json({ feature: 'useSemgrep', tools: [{ tool: 'semgrep', installed: true, installable: true }], ready: true, missing: [] });
      }
      return undefined;
    });

    renderSection();

    await waitFor(() => expect(screen.getByTestId('semgrep-gate-select')).toHaveValue('blocking'));
    expect(screen.getByTestId('semgrep-configs-input')).toHaveValue('p/default\nrules/x.yml');
  });

  it('toggling Semgrep saves enabled', async () => {
    const view = { ...BASE_VIEW, enabled: false };
    const { fetchMock } = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(view);
      if (method === 'PUT' && url === '/api/semgrep/settings') return Response.json({ ...view, enabled: true });
      return undefined;
    });

    renderSection();
    const toggle = await screen.findByTestId('semgrep-enabled-toggle');
    fireEvent.click(toggle);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/semgrep/settings', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ enabled: true }),
    })));
  });

  it('keeps the saved view when a stale settings GET resolves after the save', async () => {
    let getCalls = 0;
    let resolveSecondGet: ((response: Response) => void) | undefined;
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') {
        getCalls += 1;
        if (getCalls === 1) return Response.json(BASE_VIEW);
        return new Promise<Response>((resolve) => { resolveSecondGet = resolve; });
      }
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') {
        return Response.json({ feature: 'useSemgrep', tools: [{ tool: 'semgrep', installed: true, installable: true }], ready: true, missing: [] });
      }
      if (method === 'PUT' && url === '/api/semgrep/settings') return Response.json({ ...BASE_VIEW, gate: 'blocking' });
      return undefined;
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(<QueryClientProvider client={client}><SecuritySection /></QueryClientProvider>);
    await waitFor(() => expect(screen.getByTestId('semgrep-gate-select')).toHaveValue('advisory'));

    // A background refetch of the settings query starts and stays in flight while the
    // save below runs — the exact race CodeRabbit flagged.
    void client.refetchQueries({ queryKey: ['semgrep-settings'] });
    await waitFor(() => expect(getCalls).toBe(2));

    fireEvent.change(screen.getByTestId('semgrep-gate-select'), { target: { value: 'blocking' } });
    await waitFor(() => expect(screen.getByTestId('semgrep-gate-select')).toHaveValue('blocking'));

    // The stale GET resolves after the save landed; cancelQueries must stop it from
    // reverting the cache (and the select) back to the pre-save value.
    resolveSecondGet?.(Response.json({ ...BASE_VIEW, gate: 'advisory' }));
    // The stale response resolves through a real microtask/macrotask chain
    // (fetch -> res.json() -> query dispatch -> observer notify); give it room to land,
    // then assert it did not win.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByTestId('semgrep-gate-select')).toHaveValue('blocking');
  });

  it('disables the install button while Semgrep is off', async () => {
    const view = { ...BASE_VIEW, enabled: false };
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(view);
      return undefined;
    });

    renderSection();
    const button = await screen.findByTestId('semgrep-install-button');
    expect(button).toBeDisabled();
    await waitFor(() => expect(screen.getByTestId('semgrep-install-status')).toHaveTextContent('Turn Semgrep on to install it.'));
  });

  it('shows a failure state and retries the install status check', async () => {
    let installStatusCalls = 0;
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(BASE_VIEW);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') {
        installStatusCalls += 1;
        if (installStatusCalls === 1) return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
        return Response.json({ feature: 'useSemgrep', tools: [{ tool: 'semgrep', installed: true, installable: true }], ready: true, missing: [] });
      }
      return undefined;
    });

    renderSection();
    await waitFor(() => expect(screen.getByTestId('semgrep-install-status'))
      .toHaveTextContent('Failed to check the install state: Failed to fetch Semgrep install status (HTTP 500)'));
    expect(screen.queryByTestId('semgrep-install-button')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('semgrep-install-status-retry'));

    await waitFor(() => expect(screen.getByTestId('semgrep-install-status')).toHaveTextContent('1.180.0 installed'));
  });

  it('install posts tool semgrep and shows the message', async () => {
    let installStatusCalls = 0;
    installStrictFetchMock(({ method, url, init }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(BASE_VIEW);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') {
        installStatusCalls += 1;
        return Response.json({ feature: 'useSemgrep', tools: [{ tool: 'semgrep', installed: false, installable: true }], ready: false, missing: ['semgrep'] });
      }
      if (method === 'POST' && url === '/api/prereqs/install') {
        expect(JSON.parse(String(init?.body))).toEqual({ tool: 'semgrep' });
        return Response.json({ success: true, message: 'installed 1.180.0' });
      }
      return undefined;
    });

    renderSection();
    const button = await screen.findByTestId('semgrep-install-button');
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);

    await waitFor(() => expect(screen.getByTestId('semgrep-install-message')).toHaveTextContent('installed 1.180.0'));
    await waitFor(() => expect(installStatusCalls).toBe(2));
  });

  it('re-reads the install status once after an install request and never polls (NFR-2)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let installStatusCalls = 0;
    installStrictFetchMock(({ method, url, init }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(BASE_VIEW);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') {
        installStatusCalls += 1;
        return Response.json({
          feature: 'useSemgrep',
          // The install fails and the tool stays uninstalled: no later event ever
          // reports installed === true, so a poll gated on that would never stop.
          tools: [{ tool: 'semgrep', installed: false, installable: true }],
          ready: false,
          missing: ['semgrep'],
        });
      }
      if (method === 'POST' && url === '/api/prereqs/install') {
        expect(JSON.parse(String(init?.body))).toEqual({ tool: 'semgrep' });
        return Response.json({ success: false, message: 'install failed' });
      }
      return undefined;
    });

    try {
      renderSection();
      const button = await screen.findByTestId('semgrep-install-button');
      await waitFor(() => expect(button).toBeEnabled());
      const callsBeforeInstall = installStatusCalls;
      fireEvent.click(button);
      await waitFor(() => expect(screen.getByTestId('semgrep-install-message')).toHaveTextContent('install failed'));

      // Exactly one re-read follows the install request (D12), never a repeating poll.
      await waitFor(() => expect(installStatusCalls).toBe(callsBeforeInstall + 1));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(installStatusCalls).toBe(callsBeforeInstall + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the server's 400 error", async () => {
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(BASE_VIEW);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') {
        return Response.json({ feature: 'useSemgrep', tools: [{ tool: 'semgrep', installed: true, installable: true }], ready: true, missing: [] });
      }
      if (method === 'PUT' && url === '/api/semgrep/settings') {
        return new Response(JSON.stringify({ error: 'config.yaml: security.semgrep.gate must be one of …' }), { status: 400 });
      }
      return undefined;
    });

    renderSection();
    const select = await screen.findByTestId('semgrep-gate-select');
    fireEvent.change(select, { target: { value: 'blocking' } });

    await waitFor(() => expect(screen.getByTestId('semgrep-settings-error'))
      .toHaveTextContent('config.yaml: security.semgrep.gate must be one of …'));
  });

  it('does not save an empty configs list', async () => {
    const { fetchMock } = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(BASE_VIEW);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') {
        return Response.json({ feature: 'useSemgrep', tools: [{ tool: 'semgrep', installed: true, installable: true }], ready: true, missing: [] });
      }
      return undefined;
    });

    renderSection();
    const textarea = await screen.findByTestId('semgrep-configs-input');
    fireEvent.change(textarea, { target: { value: '' } });
    fireEvent.blur(textarea);

    await waitFor(() => expect(screen.getByTestId('semgrep-settings-error')).toHaveTextContent('Add at least one rule config'));
    expect(fetchMock).not.toHaveBeenCalledWith('/api/semgrep/settings', expect.objectContaining({ method: 'PUT' }));
  });

  it('clears the stale installed state after Semgrep is turned off', async () => {
    const { fetchMock } = installStrictFetchMock(({ method, url, init }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(BASE_VIEW);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') {
        return Response.json({ feature: 'useSemgrep', tools: [{ tool: 'semgrep', installed: true, installable: true }], ready: true, missing: [] });
      }
      if (method === 'PUT' && url === '/api/semgrep/settings') {
        expect(JSON.parse(String(init?.body))).toEqual({ enabled: false });
        return Response.json({ ...BASE_VIEW, enabled: false });
      }
      return undefined;
    });

    renderSection();
    await waitFor(() => expect(screen.getByTestId('semgrep-install-status')).toHaveTextContent('1.180.0 installed'));

    fireEvent.click(await screen.findByTestId('semgrep-enabled-toggle'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/semgrep/settings', expect.objectContaining({ method: 'PUT' })));
    await waitFor(() => expect(screen.getByTestId('semgrep-install-status')).toHaveTextContent('Turn Semgrep on to install it.'));
    expect(screen.getByTestId('semgrep-install-status')).not.toHaveClass('text-success');
    expect(screen.getByTestId('semgrep-install-button')).toBeInTheDocument();
  });

  it('serializes saves and keeps the latest view', async () => {
    let resolveFirstPut: ((response: Response) => void) | undefined;
    let putCalls = 0;
    installStrictFetchMock(({ method, url, init }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(BASE_VIEW);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') {
        return Response.json({ feature: 'useSemgrep', tools: [{ tool: 'semgrep', installed: true, installable: true }], ready: true, missing: [] });
      }
      if (method === 'PUT' && url === '/api/semgrep/settings') {
        putCalls += 1;
        if (putCalls === 1) {
          expect(JSON.parse(String(init?.body))).toEqual({ severity: 'WARNING' });
          return new Promise<Response>((resolve) => { resolveFirstPut = resolve; });
        }
        expect(JSON.parse(String(init?.body))).toEqual({ gate: 'blocking' });
        return Response.json({ ...BASE_VIEW, severity: 'WARNING', gate: 'blocking' });
      }
      return undefined;
    });

    renderSection();
    const severitySelect = await screen.findByTestId('semgrep-severity-select');
    const gateSelect = screen.getByTestId('semgrep-gate-select');

    fireEvent.change(severitySelect, { target: { value: 'WARNING' } });
    fireEvent.change(gateSelect, { target: { value: 'blocking' } });

    await waitFor(() => expect(putCalls).toBe(1));

    resolveFirstPut?.(Response.json({ ...BASE_VIEW, severity: 'WARNING', gate: 'advisory' }));

    await waitFor(() => expect(putCalls).toBe(2));
    await waitFor(() => expect(gateSelect).toHaveValue('blocking'));
  });

  it('shows the complete Platform egress disclosure and cancel preserves Local', async () => {
    const { fetchMock } = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(BASE_VIEW);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') return Response.json({ tools: [{ tool: 'semgrep', installed: true }] });
      return undefined;
    });
    renderSection();
    fireEvent.change(await screen.findByTestId('semgrep-tier-select'), { target: { value: 'platform' } });

    const disclosure = await screen.findByTestId('semgrep-consent-disclosure');
    expect(disclosure).toHaveTextContent('fetches your organization\'s policies');
    expect(disclosure).toHaveTextContent('finding data and surrounding code context');
    expect(disclosure).toHaveTextContent('author name and email');
    expect(disclosure).toHaveTextContent('repository identity from origin');
    expect(disclosure).toHaveTextContent('feature branch, head and merge-base commits');
    expect(disclosure).toHaveTextContent('pull request number and URL');
    expect(disclosure).toHaveTextContent('diff scan against that merge base');
    expect(disclosure).toHaveTextContent('Supply Chain');
    expect(disclosure).toHaveTextContent('Local mode sends none');
    expect(disclosure).toHaveTextContent('disposable isolated clone');
    expect(disclosure).toHaveTextContent('Semgrep Secrets');
    expect(disclosure).toHaveTextContent('proprietary-engine downloads');
    expect(disclosure).toHaveTextContent('Managed Scanning or source-bundle upload');
    expect(disclosure).toHaveTextContent('never to an agent session');

    fireEvent.click(screen.getByTestId('semgrep-consent-cancel'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId('semgrep-tier-select')).toHaveValue('local');
    expect(fetchMock).not.toHaveBeenCalledWith('/api/semgrep/settings', expect.objectContaining({ method: 'PUT' }));
  });

  it('refuses Platform consent without an existing or newly entered token', async () => {
    const { fetchMock } = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(BASE_VIEW);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') return Response.json({ tools: [{ tool: 'semgrep', installed: true }] });
      return undefined;
    });
    renderSection();
    fireEvent.change(await screen.findByTestId('semgrep-tier-select'), { target: { value: 'platform' } });
    fireEvent.click(await screen.findByTestId('semgrep-consent-confirm'));
    expect(await screen.findByTestId('semgrep-consent-error')).toHaveTextContent('Add a Semgrep Platform token');
    expect(fetchMock).not.toHaveBeenCalledWith('/api/semgrep/settings', expect.objectContaining({ method: 'PUT' }));
  });

  it('sends one atomic consent request, waits for success, and never caches the token', async () => {
    const token = 'a'.repeat(64);
    let resolvePut: ((response: Response) => void) | undefined;
    const { fetchMock } = installStrictFetchMock(({ method, url, init }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(BASE_VIEW);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') return Response.json({ tools: [{ tool: 'semgrep', installed: true }] });
      if (method === 'PUT' && url === '/api/semgrep/settings') {
        expect(JSON.parse(String(init?.body))).toEqual({ tier: 'platform', token });
        return new Promise<Response>((resolve) => { resolvePut = resolve; });
      }
      return undefined;
    });
    const { queryClient } = renderSection();
    fireEvent.change(await screen.findByTestId('semgrep-tier-select'), { target: { value: 'platform' } });
    fireEvent.change(await screen.findByTestId('semgrep-consent-token'), { target: { value: token } });
    fireEvent.click(screen.getByTestId('semgrep-consent-confirm'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/semgrep/settings', expect.objectContaining({ method: 'PUT' })));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByTestId('semgrep-tier-select')).toHaveValue('local');
    resolvePut?.(Response.json(PLATFORM_VIEW));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByTestId('semgrep-tier-select')).toHaveValue('platform');
    expect(JSON.stringify(queryClient.getQueryData(['semgrep-settings']))).not.toContain(token);
  });

  it('keeps failed consent open with an inline error and the cached Local tier', async () => {
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(BASE_VIEW);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') return Response.json({ tools: [{ tool: 'semgrep', installed: true }] });
      if (method === 'PUT' && url === '/api/semgrep/settings') return new Response('{}', { status: 500 });
      return undefined;
    });
    renderSection();
    fireEvent.change(await screen.findByTestId('semgrep-tier-select'), { target: { value: 'platform' } });
    fireEvent.change(await screen.findByTestId('semgrep-consent-token'), { target: { value: 'b'.repeat(64) } });
    fireEvent.click(screen.getByTestId('semgrep-consent-confirm'));

    expect(await screen.findByTestId('semgrep-consent-error')).toHaveTextContent('Failed to save Semgrep settings (HTTP 500)');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByTestId('semgrep-tier-select')).toHaveValue('local');
  });

  it('shows environment-backed token state without replacement or removal controls', async () => {
    installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') {
        return Response.json({ ...PLATFORM_VIEW, tokenSource: 'environment' });
      }
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') return Response.json({ tools: [{ tool: 'semgrep', installed: true }] });
      return undefined;
    });
    renderSection();
    expect(await screen.findByTestId('semgrep-token-source')).toHaveTextContent('Environment');
    expect(screen.getByText(/Configured through SEMGREP_APP_TOKEN/)).toBeInTheDocument();
    expect(screen.queryByTestId('semgrep-token-input')).not.toBeInTheDocument();
    expect(screen.queryByTestId('semgrep-token-remove')).not.toBeInTheDocument();
  });

  it('replaces and removes a config-held token, and Local downgrade needs no consent', async () => {
    const replacement = 'c'.repeat(64);
    const bodies: unknown[] = [];
    installStrictFetchMock(({ method, url, init }) => {
      if (method === 'GET' && url === '/api/semgrep/settings') return Response.json(PLATFORM_VIEW);
      if (method === 'GET' && url === '/api/prereqs/useSemgrep') return Response.json({ tools: [{ tool: 'semgrep', installed: true }] });
      if (method === 'PUT' && url === '/api/semgrep/settings') {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        if ('tier' in body) return Response.json({ ...BASE_VIEW, tier: 'local' });
        return Response.json(body.token === null ? { ...PLATFORM_VIEW, tokenConfigured: false, tokenSource: 'none' } : PLATFORM_VIEW);
      }
      return undefined;
    });
    renderSection();
    fireEvent.change(await screen.findByTestId('semgrep-token-input'), { target: { value: replacement } });
    fireEvent.click(screen.getByTestId('semgrep-token-save'));
    await waitFor(() => expect(bodies).toContainEqual({ token: replacement }));

    fireEvent.click(screen.getByTestId('semgrep-token-remove'));
    await waitFor(() => expect(bodies).toContainEqual({ token: null }));

    fireEvent.change(screen.getByTestId('semgrep-tier-select'), { target: { value: 'local' } });
    await waitFor(() => expect(bodies).toContainEqual({ tier: 'local' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
