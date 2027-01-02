import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WorkhorsePanel } from '../WorkhorsePanel';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

type ClaudeAuthOverride = { loggedIn?: boolean; hasAnthropicApiKey?: boolean };
type SettingsOverride = { providers?: Partial<Record<string, boolean>> };

function installFetchMock(opts: { unavailable?: Record<string, string>; settings?: SettingsOverride; claudeAuth?: ClaudeAuthOverride; workhorses?: Partial<Record<'expensive' | 'mid' | 'cheap', string>> } = {}) {
  const providers = opts.settings?.providers ?? { anthropic: true, kimi: true };
  const claudeAuth = opts.claudeAuth ?? { loggedIn: true, hasAnthropicApiKey: false };

  global.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = input.toString();
    if (url === '/api/settings' && init?.method === 'PUT') {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true }) } as Response);
    }
    if (url === '/api/settings') {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          workhorses: {
            expensive: 'claude-opus-4-7',
            mid: 'claude-sonnet-4-6',
            cheap: 'claude-haiku-4-5',
            ...opts.workhorses,
          },
          models: { providers },
        }),
      } as Response);
    }
    if (url === '/api/settings/available-models') {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          anthropic: [
            { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', costPer1MTokens: 45 },
            { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', costPer1MTokens: 15 },
          ],
          kimi: [
            { id: 'kimi-k2.6-flash', name: 'Kimi K2.6 Flash', costPer1MTokens: 1 },
          ],
          ...(opts.unavailable ? { xai: [{ id: 'grok-5-beta', name: 'Grok 5 (beta)', costPer1MTokens: 2 }] } : {}),
        }),
      } as Response);
    }
    if (url === '/api/settings/model-access' && opts.unavailable) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ unavailable: opts.unavailable }) } as Response);
    }
    if (url === '/api/settings/claude-auth') {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(claudeAuth),
      } as Response);
    }
    return Promise.resolve({ ok: false, text: () => Promise.resolve('not found') } as Response);
  }) as unknown as typeof fetch;
}

function renderPanel() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <WorkhorsePanel />
    </QueryClientProvider>,
  );
}

describe('WorkhorsePanel', () => {
  beforeEach(() => {
    installFetchMock({ settings: { providers: { anthropic: false, kimi: true } } });
  });

  it('disables a model the saved key cannot use, and still shows it where it is stored (PAN-8570)', async () => {
    const reason = 'Not available for this xAI key. Needs beta access from xAI: the model list of this key does not have grok-5-beta.';
    installFetchMock({ unavailable: { 'grok-5-beta': reason }, workhorses: { expensive: 'grok-5-beta' } });
    renderPanel();

    const name = `Grok 5 (beta) — ${reason}`;
    const option = async (slot: string) => within(await screen.findByLabelText(slot)).findByRole('option', { name });
    expect(await option('Mid')).toBeDisabled();
    expect(await option('Expensive')).toBeEnabled();
    expect(screen.getByLabelText('Expensive')).toHaveValue('grok-5-beta');
  });

  it('renders three workhorse dropdowns with descriptions and provider-grouped model labels', async () => {
    renderPanel();

    expect(await screen.findByLabelText('Expensive')).toBeInTheDocument();
    expect(screen.getByLabelText('Mid')).toBeInTheDocument();
    expect(screen.getByLabelText('Cheap')).toBeInTheDocument();
    expect(screen.getByText('Strongest, costly — plan/review default')).toBeInTheDocument();
    expect(screen.getByText('Balanced default')).toBeInTheDocument();
    expect(screen.getByText('Fast & cheap — universal inspect')).toBeInTheDocument();
    expect(screen.getAllByText('Claude Opus 4.7').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Kimi K2.6 Flash').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('alert')[0]).toHaveTextContent('Anthropic is not configured');
  });

  it('keeps a stored model selected that no list offers now (PAN-8204)', async () => {
    installFetchMock({ workhorses: { cheap: 'custom:acme/vendor/nested/model' } });
    renderPanel();
    expect(await screen.findByLabelText('Cheap')).toHaveValue('custom:acme/vendor/nested/model');
    expect(screen.getAllByRole('option', { name: 'custom:acme/vendor/nested/model' })).toHaveLength(1);
  });

  it('round-trips workhorse edits through PUT /api/settings', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.selectOptions(await screen.findByLabelText('Cheap'), 'kimi-k2.6-flash');

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ method: 'PUT' }));
    });

    const putCall = vi.mocked(global.fetch).mock.calls.find(([url, init]) => (
      url.toString() === '/api/settings' && init?.method === 'PUT'
    ));
    expect(JSON.parse(putCall?.[1]?.body as string).workhorses).toMatchObject({
      expensive: 'claude-opus-4-7',
      mid: 'claude-sonnet-4-6',
      cheap: 'kimi-k2.6-flash',
    });
  });
});

describe('WorkhorsePanel — Anthropic spend warning (regression PAN-1093 follow-up)', () => {
  it('does NOT warn about spend when user is on Claude subscription (no ANTHROPIC_API_KEY)', async () => {
    installFetchMock({
      settings: { providers: { anthropic: true, kimi: true } },
      claudeAuth: { loggedIn: true, hasAnthropicApiKey: false },
    });
    renderPanel();

    expect(await screen.findByLabelText('Expensive')).toBeInTheDocument();
    // Wait for claude-auth query to resolve.
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith('/api/settings/claude-auth');
    });
    // Give React Query a tick to apply the resolved data.
    await new Promise((r) => setTimeout(r, 0));

    expect(screen.queryByText(/will bill the Anthropic API/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/may incur Anthropic spend/i)).not.toBeInTheDocument();
  });

  it('DOES warn about spend when ANTHROPIC_API_KEY is set (api-key auth)', async () => {
    installFetchMock({
      settings: { providers: { anthropic: true, kimi: true } },
      claudeAuth: { loggedIn: true, hasAnthropicApiKey: true },
    });
    renderPanel();

    expect(await screen.findByLabelText('Expensive')).toBeInTheDocument();
    expect(
      await screen.findAllByText(/Anthropic API key in use; roles using this workhorse will bill the Anthropic API\./i),
    ).not.toHaveLength(0);
  });

  it('warns about not-configured (independent of auth mode) when provider is disabled', async () => {
    installFetchMock({
      settings: { providers: { anthropic: false, kimi: true } },
      claudeAuth: { loggedIn: true, hasAnthropicApiKey: true },
    });
    renderPanel();

    expect(await screen.findByLabelText('Expensive')).toBeInTheDocument();
    expect(
      await screen.findAllByText(/Anthropic is not configured/i),
    ).not.toHaveLength(0);
    // The "not configured" branch wins over the api-key spend branch.
    expect(screen.queryByText(/will bill the Anthropic API/i)).not.toBeInTheDocument();
  });
});

describe('WorkhorsePanel on a retired model (PAN-8044)', () => {
  it('keeps the stored model selected, says so, and saves the successor only on a click', async () => {
    const user = userEvent.setup();
    installFetchMock({ workhorses: { mid: 'grok-build-0.1' } });
    renderPanel();

    const select = await screen.findByLabelText<HTMLSelectElement>('Mid');
    expect(select).toHaveValue('grok-build-0.1');
    expect(select.selectedOptions[0]).toHaveTextContent(/\(no longer offered\)$/);
    expect(screen.getAllByTestId('retired-model-notice')).toHaveLength(1);
    const puts = () => vi.mocked(global.fetch).mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(puts()).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Use Grok 4.7' }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(JSON.parse(String(puts()[0]![1]!.body)).workhorses).toMatchObject({ expensive: 'claude-opus-4-7', mid: 'grok-4.7' });
  });
});
