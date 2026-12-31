/**
 * PAN-6434 WI-12: the Settings → Providers → Google Antigravity panel, with fetch and popoutTerminal
 * mocked. Never run these actions against a live dashboard: Sign out is a real machine-wide
 * `agy logout`, and the select rewrites config.yaml.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AntigravityAuthPanel, SIGN_IN_POLL_MS, type AntigravityAuthStatus } from '../AntigravityAuthPanel';

const popoutTerminal = vi.hoisted(() => vi.fn());
vi.mock('../../../TerminalPanel', () => ({ popoutTerminal }));
vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({}) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

const SIGNED_IN: AntigravityAuthStatus = {
  installed: true, signedIn: true, setting: 'auto', method: 'google-sign-in', ready: true, error: null, keyringUnavailable: null, autoFallback: null,
};
const SIGNED_OUT: AntigravityAuthStatus = {
  installed: true, signedIn: false, setting: 'auto', method: null, ready: false, error: 'Antigravity needs a Google sign-in, a Gemini API key or Agent Platform credentials.',
  keyringUnavailable: null, autoFallback: null,
};

let status: AntigravityAuthStatus;
let fetchMock: ReturnType<typeof vi.fn>;
/** The install job of agy, as the server reports it. */
let agyJob: Record<string, unknown>;

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' }, ...init });
}

beforeEach(() => {
  status = SIGNED_IN;
  popoutTerminal.mockReset();
  agyJob = { state: 'idle' };
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/settings/antigravity-auth' && method === 'GET') return json(status);
    if (url === '/api/settings/antigravity-auth/sign-in') return json({ sessionName: 'reauth-agy' });
    if (url === '/api/settings/antigravity-auth/sign-out') return json(SIGNED_OUT);
    if (url === '/api/settings/antigravity-auth/mode') {
      const { mode } = JSON.parse(String(init?.body)) as { mode: AntigravityAuthStatus['setting'] };
      return json({ ...status, setting: mode, method: mode === 'api-key' ? 'gemini-api-key' : status.method });
    }
    if (url === '/api/prereqs/installs') return json({ starting: false, targets: { agy: { block: null, job: agyJob } } });
    if (url === '/api/prereqs/installs/agy' && method === 'POST') {
      agyJob = { state: 'running', trigger: 'button', startedAt: '2026-12-31T10:00:00.000Z', detail: null, missing: null };
      return json({ block: null, job: agyJob }, { status: 202 });
    }
    return json({ error: 'unexpected' }, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderPanel(googleEnabled = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AntigravityAuthPanel googleEnabled={googleEnabled} />
    </QueryClientProvider>,
  );
}

const calls = (path: string, method: string) =>
  fetchMock.mock.calls.filter(([url, init]) => url === `/api/settings/antigravity-auth${path}` && ((init as RequestInit | undefined)?.method ?? 'GET') === method);

describe('AntigravityAuthPanel (PAN-6434)', () => {
  it('shows a Google sign-in and offers Sign out', async () => {
    renderPanel();
    expect(await screen.findByText('Signed in with Google')).toBeInTheDocument();
    expect(screen.getByText('Uses: Google sign-in')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  });

  it('opens the sign-in terminal from the row, which alone says that nobody is signed in (PAN-8321)', async () => {
    status = SIGNED_OUT;
    renderPanel();
    expect(await screen.findByText('Continue with Google')).toBeInTheDocument();
    expect(screen.getByText('May also work without paying. 18 or older, not in every country')).toBeInTheDocument();
    expect(screen.queryByText(/not signed in|^Uses:|no credential/)).toBeNull();
    expect(screen.queryByText(SIGNED_OUT.error!)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(popoutTerminal).toHaveBeenCalledWith('reauth-agy', 'Antigravity sign-in'));
    expect(calls('/sign-in', 'POST')).toHaveLength(1);
  });

  it('re-reads the status every 3 s after sign-in until agy is signed in', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    status = SIGNED_OUT;
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(popoutTerminal).toHaveBeenCalled());
    const before = calls('', 'GET').length;
    status = SIGNED_IN;
    await act(async () => { await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MS + 100); });
    await waitFor(() => expect(calls('', 'GET').length).toBeGreaterThan(before));
    expect(await screen.findByText('Signed in with Google')).toBeInTheDocument();
    const settled = calls('', 'GET').length;
    await act(async () => { await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MS * 3); });
    expect(calls('', 'GET').length).toBe(settled);
  });

  it('saves the credential choice through PUT /mode', async () => {
    renderPanel();
    await screen.findByText('Signed in with Google');
    fireEvent.change(screen.getByRole('combobox', { name: 'Antigravity credential' }), { target: { value: 'api-key' } });
    await waitFor(() => expect(calls('/mode', 'PUT')).toHaveLength(1));
    expect(JSON.parse(String((calls('/mode', 'PUT')[0]![1] as RequestInit).body))).toEqual({ mode: 'api-key' });
    expect(await screen.findByText('Uses: Gemini API key')).toBeInTheDocument();
  });

  it('signs out only after the confirmation and shows the signed-out state', async () => {
    renderPanel();
    await screen.findByText('Signed in with Google');
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/also signs out your own agy CLI/)).toBeInTheDocument();
    expect(calls('/sign-out', 'POST')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(calls('/sign-out', 'POST')).toHaveLength(1));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks to turn on the Google provider while it is off', async () => {
    renderPanel(false);
    expect(screen.getByText('Turn on the Google provider to use Antigravity models. No API key is needed with Google sign-in.')).toBeInTheDocument();
    await screen.findByText('Signed in with Google');
  });

  it('installs from Settings, then offers the sign-in (PAN-8321)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    status = {
      installed: false, signedIn: false, setting: 'auto', method: null, ready: false, error: 'agy is not installed',
      keyringUnavailable: null, autoFallback: null,
    };
    const started = { trigger: 'button', startedAt: '2026-12-31T10:00:00.000Z' };
    renderPanel();
    expect(await screen.findByText('Continue with Google')).toBeInTheDocument();
    expect(screen.queryByText(/agy is not installed/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Set up' }));
    expect(await screen.findByText('Installing…')).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url, init]) => url === '/api/prereqs/installs/agy' && init?.method === 'POST')).toHaveLength(1);

    status = SIGNED_OUT;
    agyJob = { state: 'succeeded', ...started, finishedAt: started.startedAt };
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.getByText('Continue with Google')).toBeInTheDocument();
  });

  it('still names a missing credential that is not the sign-in (PAN-8321)', async () => {
    status = { ...SIGNED_OUT, setting: 'api-key', error: 'Antigravity is set to the Gemini API key, but no key is saved.' };
    renderPanel();
    expect(await screen.findByText(status.error!)).toBeInTheDocument();
  });

  it('shows the keyring timeout once, without the message of the resolver (ac1)', async () => {
    status = {
      installed: true, signedIn: false, setting: 'auto', method: null, ready: false, error: 'agy could not reach the system keyring',
      keyringUnavailable: { recordedAt: '2026-01-01T09:02:00.000Z', retryAt: '2026-01-01T10:02:00.000Z' },
      autoFallback: null,
    };
    renderPanel();
    expect(await screen.findByText(/agy recorded a keyring timeout at/)).toBeInTheDocument();
    expect(screen.queryByText('agy could not reach the system keyring')).toBeNull();
    expect(screen.getByText(/Unlock the keyring; agy tries it again after that time\./)).toBeInTheDocument();
  });

  it('shows the automatic-mode fallback wording on the Uses line (ac2)', async () => {
    status = {
      installed: true, signedIn: false, setting: 'auto', method: 'agent-platform', ready: true, error: null,
      keyringUnavailable: null,
      autoFallback: { reason: 'not-signed-in' },
    };
    renderPanel();
    expect(await screen.findByText('Uses: Agent Platform (automatic mode: agy is not signed in with Google)')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Automatic (Google sign-in, then Agent Platform)' })).toBeInTheDocument();
  });
});
