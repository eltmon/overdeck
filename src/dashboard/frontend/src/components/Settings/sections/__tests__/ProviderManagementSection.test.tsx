import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../../../DialogProvider';
import { ProviderManagementSection } from '../ProviderManagementSection';
import type { SettingsConfig } from '../../types';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

const formData = {
  models: {
    providers: { anthropic: true, grok: true },
    provider_harnesses: {},
    provider_default_harnesses: { grok: 'grok' },
  },
  api_keys: {},
} as unknown as SettingsConfig;

/** The Custom gateways panel reads with react-query and confirms with the page's dialog (PAN-8204). */
function renderInPage(section: ReactElement) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider>{section}</DialogProvider>
    </QueryClientProvider>,
  );
}

describe('ProviderManagementSection Grok Build row (PAN-5078)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the Grok sign-in badge and the grok login help', async () => {
    const user = userEvent.setup();
    renderInPage(
      <ProviderManagementSection
        claudeAuth={null}
        codexAuth={undefined}
        formData={formData}
        onOpenRouterApiKeySaved={vi.fn()}
        onSettingsChange={vi.fn()}
      />,
    );

    expect(screen.queryByText(/harness\/model permutations/)).not.toBeInTheDocument(); // PAN-8474
    expect(screen.getByText('Grok sign-in')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Expand Grok Build details' }));
    expect(screen.getByText(/Overdeck uses Grok Build’s saved sign-in/)).toBeInTheDocument();
    expect(screen.getAllByText('grok login')).toHaveLength(2); // signing in, and again after the move to CLI 2.x
    expect(screen.getByText('grok update --channel unified')).toBeInTheDocument();
  });
});

describe('ProviderManagementSection Google default harness (PAN-5587)', () => {
  const REASON = 'Gemini models run only through Antigravity. Select the Antigravity harness.';

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function renderGoogle(savedHarness?: string) {
    const user = userEvent.setup();
    const googleForm = {
      ...formData,
      models: {
        providers: { anthropic: true, google: true },
        provider_harnesses: savedHarness ? { google: savedHarness } : {},
        provider_default_harnesses: { google: 'antigravity' },
      },
    } as unknown as SettingsConfig;
    // The expanded Google row hosts the Antigravity panel, which reads its status with react-query (PAN-6434).
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DialogProvider>
        <ProviderManagementSection
          claudeAuth={null}
          codexAuth={undefined}
          formData={googleForm}
          onOpenRouterApiKeySaved={vi.fn()}
          onSettingsChange={vi.fn()}
        />
      </DialogProvider></QueryClientProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Expand Google details' }));
    return { user, select: within(document.getElementById('provider-google')!).getByLabelText<HTMLSelectElement>(/^Default harness/) };
  }

  it('offers only Antigravity for Google and offers it for no other provider (PAN-7431)', async () => {
    const { user, select } = await renderGoogle();
    expect([...select.options].map((option) => option.text)).toEqual(['Default (Antigravity)', 'Antigravity (recommended)']);
    expect(screen.queryByText(REASON)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Expand Anthropic details' }));
    expect(screen.getAllByRole('option', { name: /^Antigravity/ })).toHaveLength(1);
  });

  it('shows a saved other harness as a disabled option with the reason (PAN-7431)', async () => {
    const { select } = await renderGoogle('pi');
    expect(select.value).toBe('pi');
    expect([...select.options].filter((option) => option.disabled).map((option) => option.text)).toEqual([expect.stringMatching(/^pi \(not allowed\)$/i)]);
    expect(screen.getByText(REASON)).toBeInTheDocument();
  });
});

describe('ProviderManagementSection xAI API row (PAN-6367)', () => {
  const xaiForm = {
    ...formData,
    models: { providers: { anthropic: true, xai: false }, provider_harnesses: {}, provider_default_harnesses: { xai: 'pi' } },
    api_keys: {},
  } as unknown as SettingsConfig;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderSection(onSettingsChange = vi.fn()) {
    renderInPage(
      <ProviderManagementSection
        claudeAuth={null}
        codexAuth={undefined}
        formData={xaiForm}
        onOpenRouterApiKeySaved={vi.fn()}
        onSettingsChange={onSettingsChange}
      />,
    );
    const row = document.getElementById('provider-xai');
    if (!row) throw new Error('xAI row not rendered');
    return { row: within(row), onSettingsChange };
  }

  it('renders the xAI API row with a No key badge', () => {
    const { row } = renderSection();
    expect(row.getByText('xAI API (Grok)')).toBeInTheDocument();
    expect(row.getByText('No key')).toBeInTheDocument();
  });

  it('saves the key typed into the xAI API input', async () => {
    const user = userEvent.setup();
    const { onSettingsChange } = renderSection();

    await user.click(screen.getByRole('button', { name: 'Expand xAI API (Grok) details' }));
    const input = document.getElementById('provider-xai-api-key');
    if (!input) throw new Error('xAI key input not rendered');
    await user.click(input);
    await user.paste('xai-typed-key');

    expect(onSettingsChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ api_keys: expect.objectContaining({ xai: 'xai-typed-key' }) }),
      { debounce: true },
    );
  });

  it('offers only pi as the xAI default harness', async () => {
    const user = userEvent.setup();
    const { row } = renderSection();

    await user.click(screen.getByRole('button', { name: 'Expand xAI API (Grok) details' }));
    expect(row.getByRole('option', { name: 'Pi (recommended)' })).toBeInTheDocument();
    for (const name of [/^Claude Code/, /^Codex/, /^oh-my-pi/]) {
      expect(row.queryByRole('option', { name })).toBeNull();
    }
  });
});
