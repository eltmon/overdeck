import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FALLBACK_GROUPS, ModelPicker, loadStoredModel, onKnownModelsSync, type Harness } from '../ModelPicker';
import { HARNESS_OPTIONS, invalidateAvailableModelsCache, ModelSelect, useAvailableModels } from '../../shared/ModelPicker/ModelPicker';
import { useNewConversationDefaults } from '../../frame/deck/newConversationDefaults';
import { modelCatalogChanged } from '../../../lib/modelCatalogRead';
import { applyDefaultConversationModel } from '../defaultConversationModel';
import { findModelDef } from '../../Settings/modelCatalog';
import { MODEL_DEPRECATIONS } from '../../../../../../lib/model-deprecations.js';

vi.mock('sonner', () => ({
  toast: { message: vi.fn() },
}));

type HarnessPolicyDecisionsMap = Record<string, Record<string, { allowed: boolean; reason?: string }>>;

function installFetchMock(options: { grokModels?: boolean; antigravityModels?: boolean; antigravityArgonRowOnlyPlain?: boolean; antigravityRowsOnly?: boolean; showHarnessModelPermutations?: boolean; missingCatalogMetadata?: boolean; harnessPolicyDecisions?: HarnessPolicyDecisionsMap; defaultConversationModel?: string; availableModelsGate?: Promise<void>; failAvailableModels?: boolean; openCodeFirst?: boolean } = {}) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = input.toString();
    if (url === '/api/settings/available-models') {
      await options.availableModelsGate;
      if (options.failAvailableModels) throw new Error('network error');
      return new Response(JSON.stringify({
        // PAN-4918: the server lists the OpenCode groups first.
        ...(options.openCodeFirst ? {
          opencode: [{ id: 'opencode/claude-sonnet-5', name: 'Claude Sonnet 5', costPer1MTokens: 3, harness: 'opencode' }],
        } : {}),
        anthropic: [
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', costPer1MTokens: 15 },
        ],
        openai: [
          { id: 'gpt-5.5', name: 'GPT-5.5', costPer1MTokens: 0 },
        ],
        google: options.antigravityRowsOnly ? [
          { id: 'gemini-4-argon', name: 'Gemini 4 Argon (1M context) — Antigravity', baseName: 'Gemini 4 Argon (1M context)', costPer1MTokens: 10, harness: 'antigravity', effortLevels: ['low', 'medium', 'high'] },
        ] : [
          { id: 'gemini-3-flash-preview', name: 'Gemini 3 Flash', costPer1MTokens: 0.4 },
          ...(options.antigravityModels ? [
            { id: 'gemini-4-argon', name: 'Gemini 4 Argon (1M context)', costPer1MTokens: 10, effortLevels: ['low', 'medium', 'high'] },
            { id: 'gemini-4-argon', name: 'Gemini 4 Argon (1M context) — Antigravity', baseName: 'Gemini 4 Argon (1M context)', costPer1MTokens: 10, harness: 'antigravity', effortLevels: ['low', 'medium', 'high'] },
          ] : []),
          // PAN-6468 D4: only the plain row, as if agy no longer serves this model under the current credential.
          ...(options.antigravityArgonRowOnlyPlain ? [
            { id: 'gemini-4-argon', name: 'Gemini 4 Argon (1M context)', costPer1MTokens: 10, effortLevels: ['low', 'medium', 'high'] },
          ] : []),
        ],
        minimax: [
          { id: 'minimax-m3', name: 'MiniMax M3', costPer1MTokens: 1 },
        ],
        zai: [
          { id: 'glm-5.1', name: 'GLM 5.1', costPer1MTokens: 2 },
        ],
        kimi: [
          { id: 'kimi-k2.6-flash', name: 'Kimi K2.6 Flash', costPer1MTokens: 1 },
        ],
        mimo: [
          { id: 'mimo-vl', name: 'MiMo VL', costPer1MTokens: 1 },
        ],
        nous: [
          { id: 'qwen/qwen3.6-plus', name: 'Qwen 3.6 Plus', costPer1MTokens: 0 },
        ],
        dashscope: [
          { id: 'qwen3-max', name: 'Qwen3 Max', costPer1MTokens: 2 },
        ],
        ...(options.grokModels ? {
          grok: [
            { id: 'grok/grok-4.6', name: 'Grok 4.6', baseName: 'Grok 4.6', costPer1MTokens: 4, harness: 'grok', effortLevels: ['low', 'medium', 'high', 'xhigh'] },
          ],
        } : {}),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === '/api/settings') {
      return new Response(JSON.stringify({
        models: {
          default_conversation_model: options.defaultConversationModel ?? 'claude-sonnet-4-6',
          provider_harnesses: {},
          provider_default_harnesses: {
            anthropic: 'claude-code',
            openai: 'codex',
            google: 'ohmypi',
            minimax: 'ohmypi',
            zai: 'ohmypi',
            kimi: 'ohmypi',
            mimo: 'ohmypi',
            openrouter: 'ohmypi',
            nous: 'ohmypi',
            dashscope: 'ohmypi',
            ...(options.openCodeFirst ? { opencode: 'opencode' } : {}),
          },
        },
        experimental: { showHarnessModelPermutations: options.showHarnessModelPermutations ?? true },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === '/api/settings/openrouter/models') {
      return new Response(JSON.stringify({
        models: options.missingCatalogMetadata
          ? [{ id: 'stealth/union-alpha', name: 'stealth/union-alpha', promptCostPer1M: null, supportsThinking: false }]
          : [{ id: 'openrouter/free-model', name: 'OpenRouter Free', promptCostPer1M: 0, supportsThinking: false }],
        favorites: options.missingCatalogMetadata ? ['stealth/union-alpha'] : ['openrouter/free-model'],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('/api/settings/harness-policy')) {
      return new Response(JSON.stringify({ decisions: options.harnessPolicyDecisions ?? {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }));
}

describe('chat ModelPicker live harness labels', () => {
  beforeEach(() => {
    localStorage.clear();
    installFetchMock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('selects a saved model whose catalog metadata is unavailable', async () => {
    installFetchMock({ missingCatalogMetadata: true });
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<ModelPicker value="claude-sonnet-4-6" onChange={onChange} />);
    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));
    const model = await screen.findByRole('button', { name: /stealth\/union-alpha/i });
    expect(within(model).getByText('Pricing unavailable')).toBeInTheDocument();
    await user.click(model);
    expect(onChange).toHaveBeenCalledWith('stealth/union-alpha', []);
  });

  it('labels non-current harness rows experimental for live conversations', async () => {
    const user = userEvent.setup();
    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={vi.fn()}
        harness="claude-code"
        onHarnessChange={vi.fn()}
        liveConversation
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    expect(within(screen.getByRole('button', { name: /^Claude Code/i })).queryByText('Experimental')).not.toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: /^oh-my-pi/i })).getByText('Experimental')).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: /^Codex/i })).getByText('Experimental')).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: /^ACP/i })).getByText('Experimental')).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: /^Kimi Code/i })).getByText('Experimental')).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: /^Muse Code/i })).getByText('Experimental')).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: /^Prime Agent/i })).getByText('Experimental')).toBeInTheDocument();
    expect(screen.getByLabelText('Claude Code logo')).toBeInTheDocument();
    expect(screen.getByLabelText('oh-my-pi logo')).toBeInTheDocument();
    expect(screen.getByLabelText('Codex logo')).toBeInTheDocument();
    expect(screen.getByLabelText('ACP logo')).toBeInTheDocument();
    expect(screen.getByLabelText('Kimi Code logo')).toBeInTheDocument();
    expect(screen.getByLabelText('OpenCode logo')).toBeInTheDocument();
    expect(screen.getByLabelText('Muse Code logo')).toBeInTheDocument();
    expect(screen.getByLabelText('Prime Agent logo')).toBeInTheDocument();
    // Every harness row except the current one (claude-code) carries the
    // experimental warning — derive the count so a new harness option does
    // not silently break this assertion.
    expect(screen.getAllByText(/May lose fidelity/)).toHaveLength(HARNESS_OPTIONS.length - 1);
    expect(screen.getByRole('button', { name: /^oh-my-pi/i })).toHaveAttribute('title', expect.stringContaining('May lose fidelity'));
  });

  it('renders provider logos from the shared registry for every known provider', async () => {
    const user = userEvent.setup();
    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={vi.fn()}
        harness="claude-code"
        onHarnessChange={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    for (const label of ['Anthropic', 'OpenAI', 'Google', 'MiniMax', 'Z.AI', 'Kimi', 'MiMo', 'Nous Portal', 'Alibaba DashScope', 'OpenRouter']) {
      expect(screen.getAllByLabelText(`${label} logo`).length).toBeGreaterThan(0);
    }
  });

  it('renders harness logos in active harness indicator chips', async () => {
    const { rerender } = render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={vi.fn()}
        harness="ohmypi"
        onHarnessChange={vi.fn()}
      />,
    );

    expect(await screen.findByTitle('oh-my-pi harness active')).toContainElement(screen.getByLabelText('oh-my-pi logo'));

    rerender(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={vi.fn()}
        harness="codex"
        onHarnessChange={vi.fn()}
      />,
    );

    expect(await screen.findByTitle('Codex harness active')).toContainElement(screen.getByLabelText('Codex logo'));
  });

  it('does not label harness rows experimental for the new-conversation composer', async () => {
    const user = userEvent.setup();
    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={vi.fn()}
        harness="claude-code"
        onHarnessChange={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    expect(screen.queryByText('Experimental')).not.toBeInTheDocument();
    expect(screen.queryByText(/May lose fidelity/)).not.toBeInTheDocument();
  });

  it('hides harness rows by default and switches to the selected model provider default harness', async () => {
    vi.unstubAllGlobals();
    installFetchMock({ showHarnessModelPermutations: false });
    const user = userEvent.setup();
    const onChange = vi.fn();
    const onHarnessChange = vi.fn();
    const onComboChange = vi.fn();
    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={onChange}
        harness="claude-code"
        onHarnessChange={onHarnessChange}
        onComboChange={onComboChange}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    expect(screen.queryByRole('button', { name: /^Pi/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Codex/i })).not.toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: /GPT-5\.5/i }));

    expect(onComboChange).toHaveBeenCalledWith('gpt-5.5', [], 'codex');
    expect(onChange).not.toHaveBeenCalled();
    expect(onHarnessChange).not.toHaveBeenCalled();
  });

  it('replaces a stale stored harness with the selected provider default before launch', async () => {
    vi.unstubAllGlobals();
    installFetchMock({ showHarnessModelPermutations: false });
    localStorage.setItem('conv-composer-harness', 'claude-code');
    const onHarnessChange = vi.fn();

    render(
      <ModelPicker
        value="gpt-5.5"
        onChange={vi.fn()}
        harness="claude-code"
        onHarnessChange={onHarnessChange}
        followProviderDefault
      />,
    );

    await waitFor(() => expect(onHarnessChange).toHaveBeenCalledWith('codex'));
    expect(localStorage.getItem('conv-composer-harness')).toBe('codex');
  });

  it('re-seeds a stored model after the available model list resolves', async () => {
    localStorage.setItem('conv-composer-model', 'kimi-k2.6-flash');
    const onChange = vi.fn();

    render(<ModelPicker value="" onChange={onChange} />);

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith('kimi-k2.6-flash', []);
    });
  });

  it('does not re-seed a live conversation', async () => {
    localStorage.setItem('conv-composer-model', 'kimi-k2.6-flash');
    const onChange = vi.fn();

    render(<ModelPicker value="" onChange={onChange} liveConversation />);

    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(expect.stringContaining('/api/settings/harness-policy'), expect.anything());
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('uses the current live-conversation state when model discovery finishes', async () => {
    vi.unstubAllGlobals();
    let releaseAvailableModels!: () => void;
    const availableModelsGate = new Promise<void>((resolve) => {
      releaseAvailableModels = resolve;
    });
    installFetchMock({ availableModelsGate });
    localStorage.setItem('conv-composer-model', 'kimi-k2.6-flash');
    const onChange = vi.fn();

    const view = render(<ModelPicker value="" onChange={onChange} />);
    view.rerender(<ModelPicker value="" onChange={onChange} liveConversation />);
    releaseAvailableModels();

    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(expect.stringContaining('/api/settings/harness-policy'), expect.anything());
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('preserves an empty selection when no stored or configured default exists', async () => {
    vi.unstubAllGlobals();
    installFetchMock({ defaultConversationModel: '' });
    applyDefaultConversationModel('');
    const onChange = vi.fn();

    render(<ModelPicker value="" onChange={onChange} />);

    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(expect.stringContaining('/api/settings/harness-policy'), expect.anything());
    });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('chat ModelPicker Antigravity rows (PAN-5587)', () => {
  beforeEach(() => {
    localStorage.clear();
    installFetchMock({ antigravityModels: true, showHarnessModelPermutations: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders the plain and the Antigravity Gemini 4 Argon rows and launches the second on antigravity', async () => {
    const user = userEvent.setup();
    const onComboChange = vi.fn();
    render(<ModelPicker value="claude-sonnet-4-6" onChange={vi.fn()} harness="claude-code" onHarnessChange={vi.fn()} onComboChange={onComboChange} />);

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    const argonRows = await screen.findAllByRole('button', { name: /Gemini 4 Argon/i });
    expect(argonRows).toHaveLength(2);
    const antigravityRow = argonRows.find((row) => /— Antigravity/.test(row.textContent ?? ''));
    expect(antigravityRow).toBeDefined();
    await user.click(antigravityRow!);

    expect(onComboChange).toHaveBeenCalledWith('gemini-4-argon', ['low', 'medium', 'high'], 'antigravity');
  });

  it('keeps an Antigravity row pick when the picker follows the provider default harness', async () => {
    const user = userEvent.setup();
    let harness: Harness = 'claude-code';
    let value = 'claude-sonnet-4-6';
    const onHarnessChange = vi.fn((next: Harness) => { harness = next; });
    const onChange = vi.fn((next: string) => { value = next; });
    const view = render(<ModelPicker value={value} onChange={onChange} harness={harness} onHarnessChange={onHarnessChange} followProviderDefault />);

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));
    const argonRows = await screen.findAllByRole('button', { name: /Gemini 4 Argon/i });
    await user.click(argonRows.find((row) => /— Antigravity/.test(row.textContent ?? ''))!);
    expect(harness).toBe('antigravity');

    view.rerender(<ModelPicker value={value} onChange={onChange} harness={harness} onHarnessChange={onHarnessChange} followProviderDefault />);

    expect(await screen.findByTitle('Antigravity harness active')).toBeInTheDocument();
    expect(onHarnessChange).not.toHaveBeenCalledWith('ohmypi');
    expect(harness).toBe('antigravity');
  });

  it('labels a live Antigravity conversation with the Antigravity row, not the Google default harness', async () => {
    render(<ModelPicker value="gemini-4-argon" onChange={vi.fn()} harness="antigravity" onHarnessChange={vi.fn()} />);

    expect(await screen.findByTitle('Antigravity harness active')).toBeInTheDocument();
    expect(screen.queryByTitle('Pi harness active')).not.toBeInTheDocument();
  });

  it('shows the chip text "Antigravity" without a harnessDetail (PAN-6468 D12, ac3)', async () => {
    render(<ModelPicker value="gemini-4-argon" onChange={vi.fn()} harness="antigravity" onHarnessChange={vi.fn()} />);
    expect(await screen.findByText('Antigravity')).toBeInTheDocument();
  });

  it('shows the launch-method chip text, title and the keyring-fallback icon from harnessDetail (PAN-6468 D12, ac2)', async () => {
    render(
      <ModelPicker
        value="gemini-4-argon"
        onChange={vi.fn()}
        harness="antigravity"
        onHarnessChange={vi.fn()}
        harnessDetail={{ text: 'API key', title: 'T', warning: true }}
      />,
    );
    const chip = await screen.findByTitle('T');
    expect(chip).toHaveTextContent('Antigravity · API key');
    expect(within(chip).getByLabelText('keyring fallback')).toBeInTheDocument();
  });

  const geminiOnlyAntigravity = {
    'gemini-4-argon': Object.fromEntries(HARNESS_OPTIONS.map(({ id }) => [id, { allowed: id === 'antigravity' }])),
  };

  it('moves a stored pi harness to Antigravity before launch (PAN-7431)', async () => {
    installFetchMock({ antigravityRowsOnly: true, defaultConversationModel: 'gemini-4-argon', showHarnessModelPermutations: false, harnessPolicyDecisions: geminiOnlyAntigravity });
    const onHarnessChange = vi.fn();
    render(<ModelPicker value="gemini-4-argon" onChange={vi.fn()} harness="pi" onHarnessChange={onHarnessChange} followProviderDefault />);

    await waitFor(() => expect(onHarnessChange).toHaveBeenCalledWith('antigravity'));
    expect(onHarnessChange).not.toHaveBeenCalledWith('ohmypi');
    expect(localStorage.getItem('conv-composer-harness')).toBe('antigravity');
    expect(screen.getByTitle('Antigravity harness active')).toBeInTheDocument();
  });

  it('shows the real harness of a started Gemini conversation on pi (PAN-7431)', async () => {
    installFetchMock({ antigravityRowsOnly: true, showHarnessModelPermutations: false, harnessPolicyDecisions: geminiOnlyAntigravity });
    const onHarnessChange = vi.fn();
    render(<ModelPicker value="gemini-4-argon" onChange={vi.fn()} harness="pi" onHarnessChange={onHarnessChange} />);

    const trigger = await screen.findByRole('button', { name: /Gemini 4 Argon/ });
    expect(within(trigger).getByTitle('Pi harness active')).toBeInTheDocument();
    expect(trigger).not.toHaveTextContent('Antigravity');
    expect(onHarnessChange).not.toHaveBeenCalled();
  });

  it('offers Antigravity as a harness option', () => {
    expect(HARNESS_OPTIONS).toContainEqual({ id: 'antigravity', label: 'Antigravity', description: 'Google Antigravity CLI over ACP (Gemini models)' });
  });
});

describe('chat ModelPicker keeps an Antigravity selection whose row is gone (PAN-6468 D4)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows "Antigravity", the not-served title and icon, and never reverts the harness (ac1)', async () => {
    localStorage.clear();
    installFetchMock({ antigravityArgonRowOnlyPlain: true, showHarnessModelPermutations: false });
    const onHarnessChange = vi.fn();
    render(
      <ModelPicker
        value="gemini-4-argon"
        onChange={vi.fn()}
        harness="antigravity"
        onHarnessChange={onHarnessChange}
        followProviderDefault
      />,
    );

    const chip = await screen.findByTitle(
      'Antigravity does not list this model for the credential it uses now; starting or relaunching it fails. Pick a "— Antigravity" model.',
    );
    expect(chip).toHaveTextContent('Antigravity');
    expect(within(chip).getByLabelText('not served')).toBeInTheDocument();
    await waitFor(() => expect(onHarnessChange).not.toHaveBeenCalled());
  });

  it('shows no "not served" icon once an Antigravity row exists for the selection (ac2)', async () => {
    localStorage.clear();
    installFetchMock({ antigravityModels: true, showHarnessModelPermutations: false });
    render(<ModelPicker value="gemini-4-argon" onChange={vi.fn()} harness="antigravity" onHarnessChange={vi.fn()} followProviderDefault />);

    expect(await screen.findByTitle('Antigravity harness active')).toBeInTheDocument();
    expect(screen.queryByLabelText('not served')).not.toBeInTheDocument();
  });

  it('never shows "not served" before the catalog fetch lands (FALLBACK_GROUPS has no Antigravity rows)', async () => {
    localStorage.clear();
    let releaseAvailableModels!: () => void;
    const availableModelsGate = new Promise<void>((resolve) => {
      releaseAvailableModels = resolve;
    });
    installFetchMock({ antigravityArgonRowOnlyPlain: true, showHarnessModelPermutations: false, availableModelsGate });

    render(<ModelPicker value="gemini-4-argon" onChange={vi.fn()} harness="antigravity" onHarnessChange={vi.fn()} followProviderDefault />);
    // Still on FALLBACK_GROUPS: no "not served" icon while the real catalog fetch is pending.
    expect(screen.queryByLabelText('not served')).not.toBeInTheDocument();

    releaseAvailableModels();
    await screen.findByLabelText('not served');
  });

  it('never shows "not served" when the available-models fetch fails outright', async () => {
    localStorage.clear();
    installFetchMock({ antigravityArgonRowOnlyPlain: true, showHarnessModelPermutations: false, failAvailableModels: true });
    render(<ModelPicker value="gemini-4-argon" onChange={vi.fn()} harness="antigravity" onHarnessChange={vi.fn()} followProviderDefault />);

    // The harness-policy fetch is the last thing loadModels does; waiting for it means the
    // whole try/catch body, including the modelsLoaded decision, has already run.
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledWith(expect.stringContaining('/api/settings/harness-policy'), expect.anything()));
    expect(screen.queryByLabelText('not served')).not.toBeInTheDocument();
  });
});

describe('chat ModelPicker Grok Build group (PAN-5078)', () => {
  beforeEach(() => {
    localStorage.clear();
    installFetchMock({ grokModels: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders a Grok Build group with the signed-in grok models', async () => {
    const user = userEvent.setup();
    render(<ModelPicker value="claude-sonnet-4-6" onChange={vi.fn()} harness="claude-code" onHarnessChange={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    // The provider group header and the Grok Build harness row both carry the label.
    expect(await screen.findByRole('button', { name: /Grok 4\.6/i })).toBeInTheDocument();
    expect(screen.getAllByText('Grok Build').length).toBeGreaterThanOrEqual(2);
  });

  it('offers Grok Build as a harness option', () => {
    expect(HARNESS_OPTIONS).toContainEqual({ id: 'grok', label: 'Grok Build', description: 'xAI Grok Build CLI over ACP' });
  });
});

describe('chat ModelPicker OpenCode rows (PAN-4918 D-6a, D-9)', () => {
  beforeEach(() => {
    localStorage.clear();
    installFetchMock({ openCodeFirst: true, showHarnessModelPermutations: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists Anthropic before OpenCode Zen, suffixes the Zen row, and picks it on the opencode harness', async () => {
    const user = userEvent.setup();
    const onComboChange = vi.fn();
    render(<ModelPicker value="claude-sonnet-4-6" onChange={vi.fn()} harness="claude-code" onHarnessChange={vi.fn()} onComboChange={onComboChange} />);

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    const zenRow = await screen.findByRole('button', { name: /Claude Sonnet 5 — OpenCode Zen/ });
    const headers = Array.from(document.querySelectorAll('div')).filter((el) => el.children.length === 0 && (el.textContent === 'Anthropic' || el.textContent === 'OpenCode Zen'));
    expect(headers.map((el) => el.textContent)).toEqual(['Anthropic', 'OpenCode Zen']);

    await user.click(zenRow);
    expect(onComboChange).toHaveBeenCalledWith('opencode/claude-sonnet-5', expect.anything(), 'opencode');
  });
});

describe('chat ModelPicker blocked harness (PAN-2528)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const BLOCK_REASON = 'ohmypi cannot run Anthropic models when authenticated via Claude Code subscription.';
  // The server emits a decision for every harness (PAN-4061); a missing key
  // is treated as not allowed, so fixtures mirror the full row.
  const blockedDecisions: HarnessPolicyDecisionsMap = {
    'claude-sonnet-4-6': {
      ohmypi: { allowed: false, reason: BLOCK_REASON },
      'claude-code': { allowed: true },
      codex: { allowed: true },
      acp: { allowed: true },
      'kimi-code': { allowed: true },
      opencode: { allowed: true },
      muse: { allowed: true },
    },
  };

  it('disables the blocked ohmypi option with the inline reason visible (PAN-2528 ac1, ac2)', async () => {
    installFetchMock({ harnessPolicyDecisions: blockedDecisions });
    const user = userEvent.setup();
    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={vi.fn()}
        harness="claude-code"
        onHarnessChange={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    const ohmypi = screen.getByRole('button', { name: /^oh-my-pi/i });
    // ac1: blocked option carries the disabled attribute
    expect(ohmypi).toBeDisabled();
    // ac2: the decision reason renders as visible inline text, not just title
    expect(within(ohmypi).getByText(BLOCK_REASON)).toBeInTheDocument();
    // title still mirrors the reason for hover affordance
    expect(ohmypi).toHaveAttribute('title', BLOCK_REASON);
  });

  it('clicking a blocked harness emits no toast and fires no callbacks (PAN-2528 ac3)', async () => {
    installFetchMock({ harnessPolicyDecisions: blockedDecisions });
    const user = userEvent.setup();
    const onHarnessChange = vi.fn();
    const onComboChange = vi.fn();
    const onChange = vi.fn();
    const { toast } = await import('sonner');

    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={onChange}
        harness="claude-code"
        onHarnessChange={onHarnessChange}
        onComboChange={onComboChange}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    // user-event respects disabled buttons — fireEvent bypasses the guard,
    // exercising the handleClick early-return path the harness attribute would
    // otherwise short-circuit at the DOM layer.
    const ohmypi = screen.getByRole('button', { name: /^oh-my-pi/i });
    fireEvent.click(ohmypi);

    expect(onHarnessChange).not.toHaveBeenCalled();
    expect(onComboChange).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(toast.message).not.toHaveBeenCalled();
  });

  it('clicking an allowed harness still fires onHarnessChange (PAN-2528 ac4)', async () => {
    installFetchMock({ harnessPolicyDecisions: blockedDecisions });
    const user = userEvent.setup();
    const onHarnessChange = vi.fn();
    const onComboChange = vi.fn();
    const onChange = vi.fn();

    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={onChange}
        harness="claude-code"
        onHarnessChange={onHarnessChange}
        onComboChange={onComboChange}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    await user.click(screen.getByRole('button', { name: /^Codex/i }));

    expect(onHarnessChange).toHaveBeenCalledWith('codex');
    expect(onComboChange).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('disables kimi-code for a non-Kimi model with the wi4 policy reason visible (PAN-1837 wi11.ac3)', async () => {
    const KIMI_ONLY_REASON = 'The Kimi Code harness runs Kimi (Moonshot) models only. Pick a Kimi model, or use the model\'s supported harness.';
    installFetchMock({
      harnessPolicyDecisions: {
        'claude-sonnet-4-6': {
          'kimi-code': { allowed: false, reason: KIMI_ONLY_REASON },
        },
      },
    });
    const user = userEvent.setup();
    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={vi.fn()}
        harness="claude-code"
        onHarnessChange={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    const kimiCode = screen.getByRole('button', { name: /^Kimi Code/i });
    expect(kimiCode).toBeDisabled();
    expect(within(kimiCode).getByText(KIMI_ONLY_REASON)).toBeInTheDocument();
  });
});

describe('chat ModelPicker Kimi harness-labeled rows (2026-08-02)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Mirrors the annotated available-models payload the server emits after the
   * 2026-08-02 change: Kimi entries carry baseName + effortLevels, native ids
   * come pre-suffixed for flat panels.
   */
  function installKimiFetchMock() {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = input.toString();
      if (url === '/api/settings/available-models') {
        return new Response(JSON.stringify({
          anthropic: [
            { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', costPer1MTokens: 15 },
          ],
          kimi: [
            { id: 'k3', name: 'Kimi K3 (256K)', costPer1MTokens: 1, harness: 'claude-code', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], baseName: 'Kimi K3 (256K)' },
            { id: 'k3[1m]', name: 'Kimi K3 (1M)', costPer1MTokens: 1, harness: 'claude-code', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], baseName: 'Kimi K3 (1M)' },
            { id: 'kimi-code/k3', name: 'Kimi K3 (1M) — Kimi Code CLI', costPer1MTokens: 1, harness: 'kimi-code', effortLevels: ['low', 'high', 'max'], baseName: 'Kimi K3 (1M)' },
            { id: 'kimi-code/k3-256k', name: 'Kimi K3 (256K) — Kimi Code CLI', costPer1MTokens: 1, harness: 'kimi-code', effortLevels: ['low', 'high', 'max'], baseName: 'Kimi K3 (256K)' },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === '/api/settings') {
        return new Response(JSON.stringify({
          models: {
            default_conversation_model: 'claude-sonnet-4-6',
            provider_harnesses: {},
            provider_default_harnesses: { anthropic: 'claude-code', kimi: 'claude-code' },
          },
          experimental: { showHarnessModelPermutations: false },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === '/api/settings/openrouter/models') {
        return new Response(JSON.stringify({ models: [], favorites: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('/api/settings/harness-policy')) {
        return new Response(JSON.stringify({ decisions: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));
  }

  it('expands Kimi models into one row per launch route with no "(native)" labels', async () => {
    installKimiFetchMock();
    const user = userEvent.setup();
    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={vi.fn()}
        harness="claude-code"
        onHarnessChange={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    // Bare ids launch through Claude Code's Anthropic-compatible route.
    expect(await screen.findByRole('button', { name: /Kimi K3 \(256K\) — Claude Code/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Kimi K3 \(1M\) — Claude Code/ })).toBeInTheDocument();
    // Native ids launch through the kimi CLI directly or over ACP.
    expect(screen.getByRole('button', { name: /Kimi K3 \(1M\) — Kimi Code CLI/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Kimi K3 \(1M\) — ACP \(Kimi Code\)/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Kimi K3 \(256K\) — Kimi Code CLI/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Kimi K3 \(256K\) — ACP \(Kimi Code\)/ })).toBeInTheDocument();
    // The old meaningless marker is gone everywhere.
    expect(screen.queryByText(/\(native/)).not.toBeInTheDocument();
  });

  it('clicking the Kimi Code CLI row picks the kimi-code harness with native effort levels', async () => {
    installKimiFetchMock();
    const user = userEvent.setup();
    const onChange = vi.fn();
    const onHarnessChange = vi.fn();
    const onComboChange = vi.fn();
    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={onChange}
        harness="claude-code"
        onHarnessChange={onHarnessChange}
        onComboChange={onComboChange}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));
    await user.click(await screen.findByRole('button', { name: /Kimi K3 \(1M\) — Kimi Code CLI/ }));

    expect(onComboChange).toHaveBeenCalledWith('kimi-code/k3', ['low', 'high', 'max'], 'kimi-code');
    expect(onChange).not.toHaveBeenCalled();
    expect(onHarnessChange).not.toHaveBeenCalled();
    expect(localStorage.getItem('conv-composer-harness')).toBe('kimi-code');
    expect(localStorage.getItem('conv-composer-model')).toBe('kimi-code/k3');
  });

  it('clicking the ACP row picks the acp harness', async () => {
    installKimiFetchMock();
    const user = userEvent.setup();
    const onComboChange = vi.fn();
    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={vi.fn()}
        harness="claude-code"
        onHarnessChange={vi.fn()}
        onComboChange={onComboChange}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));
    await user.click(await screen.findByRole('button', { name: /Kimi K3 \(256K\) — ACP \(Kimi Code\)/ }));

    expect(onComboChange).toHaveBeenCalledWith('kimi-code/k3-256k', ['low', 'high', 'max'], 'acp');
  });

  it('clicking a bare Kimi row picks the claude-code harness with five effort levels', async () => {
    installKimiFetchMock();
    const user = userEvent.setup();
    const onComboChange = vi.fn();
    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={vi.fn()}
        harness="codex"
        onHarnessChange={vi.fn()}
        onComboChange={onComboChange}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));
    await user.click(await screen.findByRole('button', { name: /Kimi K3 \(256K\) — Claude Code/ }));

    expect(onComboChange).toHaveBeenCalledWith('k3', ['low', 'medium', 'high', 'xhigh', 'max'], 'claude-code');
  });

  it('falls back to onChange + onHarnessChange when onComboChange is not provided', async () => {
    installKimiFetchMock();
    const user = userEvent.setup();
    const onChange = vi.fn();
    const onHarnessChange = vi.fn();
    render(
      <ModelPicker
        value="claude-sonnet-4-6"
        onChange={onChange}
        harness="claude-code"
        onHarnessChange={onHarnessChange}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));
    await user.click(await screen.findByRole('button', { name: /Kimi K3 \(1M\) — ACP \(Kimi Code\)/ }));

    expect(onChange).toHaveBeenCalledWith('kimi-code/k3', ['low', 'high', 'max']);
    expect(onHarnessChange).toHaveBeenCalledWith('acp');
  });

  it('trigger label shows the row matching the current harness', async () => {
    installKimiFetchMock();
    const { rerender } = render(
      <ModelPicker
        value="kimi-code/k3"
        onChange={vi.fn()}
        harness="kimi-code"
        onHarnessChange={vi.fn()}
      />,
    );

    expect(await screen.findByRole('button', { name: /Kimi K3 \(1M\) — Kimi Code CLI/ })).toBeInTheDocument();

    rerender(
      <ModelPicker
        value="kimi-code/k3"
        onChange={vi.fn()}
        harness="acp"
        onHarnessChange={vi.fn()}
      />,
    );

    expect(await screen.findByRole('button', { name: /Kimi K3 \(1M\) — ACP \(Kimi Code\)/ })).toBeInTheDocument();
  });

  it('notifies catalog-sync subscribers so a stored catalog-only model restores after load', async () => {
    installKimiFetchMock();
    // The composer stores the picked id in localStorage. At mount (before the
    // catalog fetch resolves) kimi-code/k3 is not a FALLBACK id, so the
    // composer's initial loadStoredModel falls back to the default — the
    // re-derive on catalog sync is what restores the user's pick.
    localStorage.setItem('conv-composer-model', 'kimi-code/k3');
    const restored: string[] = [];
    const unsubscribe = onKnownModelsSync(() => restored.push(loadStoredModel()));

    render(<ModelPicker value="claude-sonnet-4-6" onChange={vi.fn()} />);

    await waitFor(() => expect(restored.length).toBeGreaterThan(0));
    expect(restored[restored.length - 1]).toBe('kimi-code/k3');
    unsubscribe();
  });

  it('keeps the default when the stored model is absent from the synced catalog', async () => {
    installKimiFetchMock();
    localStorage.setItem('conv-composer-model', 'kimi-code/removed-from-catalog');
    const restored: string[] = [];
    const unsubscribe = onKnownModelsSync(() => restored.push(loadStoredModel('claude-fable-5')));

    render(<ModelPicker value="claude-sonnet-4-6" onChange={vi.fn()} />);

    await waitFor(() => expect(restored.length).toBeGreaterThan(0));
    expect(restored[restored.length - 1]).toBe('claude-fable-5');
    unsubscribe();
  });
});

describe('chat ModelPicker locked reason (PAN-5295)', () => {
  beforeEach(() => {
    localStorage.clear();
    installFetchMock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps the trigger enabled and shows only the reason, with no model rows', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<ModelPicker value="claude-sonnet-4-6" onChange={onChange} lockedReason="The model is fixed." />);
    const trigger = await screen.findByRole('button', { name: /Claude Sonnet 4\.6/i });
    expect(trigger).toBeEnabled();

    await user.click(trigger);

    const dropdown = await screen.findByTestId('model-picker-dropdown');
    expect(within(dropdown).getByTestId('model-picker-locked-reason')).toHaveTextContent('The model is fixed.');
    expect(within(dropdown).queryAllByRole('button')).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('shows the model list as before without a reason', async () => {
    const user = userEvent.setup();
    render(<ModelPicker value="claude-sonnet-4-6" onChange={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: /Claude Sonnet 4\.6/i }));

    const dropdown = await screen.findByTestId('model-picker-dropdown');
    expect(within(dropdown).queryByTestId('model-picker-locked-reason')).toBeNull();
    expect(within(dropdown).getAllByRole('button').length).toBeGreaterThan(0);
  });
});

describe('chat ModelPicker dropdown portal (PAN-4266)', () => {
  beforeEach(() => {
    localStorage.clear();
    installFetchMock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders the dropdown as a child of document.body, not the render container', async () => {
    const user = userEvent.setup();
    const { container } = render(<ModelPicker value="claude-sonnet-4-6" onChange={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: /Claude Sonnet 4\.6/i }));

    const dropdown = await screen.findByTestId('model-picker-dropdown');
    expect(dropdown.parentElement).toBe(document.body);
    expect(container).not.toContainElement(dropdown);
  });

  it('focuses the search input with preventScroll and no autofocus attribute', async () => {
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus');
    const user = userEvent.setup();
    render(<ModelPicker value="claude-sonnet-4-6" onChange={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: /Claude Sonnet 4\.6/i }));

    const search = await screen.findByRole('textbox', { name: 'Search models' });
    expect(search).not.toHaveAttribute('autofocus');

    await waitFor(() => {
      const callIndex = focusSpy.mock.calls.findIndex(
        (args) => args.length === 1 && (args[0] as FocusOptions | undefined)?.preventScroll === true,
      );
      expect(callIndex).toBeGreaterThanOrEqual(0);
      expect(focusSpy.mock.instances[callIndex]).toBe(search);
    });
  });

  it('Escape closes only the list, from the search field and from its button, and returns the focus (PAN-8431)', async () => {
    const user = userEvent.setup();
    const aroundKey = vi.fn();
    render(<div onKeyDown={aroundKey}><ModelPicker value="claude-sonnet-4-6" onChange={vi.fn()} /></div>);
    const trigger = await screen.findByRole('button', { name: /Claude Sonnet 4\.6/i });
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    for (const from of ['search', 'trigger']) {
      await user.click(trigger);
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByPlaceholderText('Search models…')).toHaveFocus();
      if (from === 'trigger') trigger.focus();
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog', { name: 'Choose a model' })).toBeNull();
      expect(trigger).toHaveFocus();
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
    }
    expect(aroundKey).not.toHaveBeenCalled();
  });

  it('returns the focus after a choice, and Tab goes round inside the list (PAN-8431)', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<ModelPicker value="claude-sonnet-4-6" onChange={onChange} />);
    const trigger = await screen.findByRole('button', { name: /Claude Sonnet 4\.6/i });
    await user.click(trigger);
    const buttons = within(screen.getByRole('dialog', { name: 'Choose a model' })).getAllByRole('button');
    buttons.at(-1)!.focus();
    await user.tab();
    expect(buttons[0]).toHaveFocus();
    await user.tab({ shift: true });
    expect(buttons.at(-1)).toHaveFocus();
    await user.click(buttons.at(-1)!);
    expect(onChange).toHaveBeenCalled();
    expect(screen.queryByTestId('model-picker-dropdown')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('puts the focus on the list of a locked picker, and Escape returns it (PAN-8431)', async () => {
    const user = userEvent.setup();
    render(<ModelPicker value="claude-sonnet-4-6" onChange={vi.fn()} lockedReason="Locked while it runs" />);
    const trigger = await screen.findByRole('button', { name: /Claude Sonnet 4\.6/i });
    await user.click(trigger);
    expect(screen.getByRole('dialog', { name: 'Choose a model' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('model-picker-dropdown')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('closes on an outside mousedown but stays open for a mousedown inside the dropdown', async () => {
    const user = userEvent.setup();
    render(<ModelPicker value="claude-sonnet-4-6" onChange={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: /Claude Sonnet 4\.6/i }));

    const dropdown = await screen.findByTestId('model-picker-dropdown');
    fireEvent.mouseDown(dropdown);
    expect(screen.queryByTestId('model-picker-dropdown')).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(screen.queryByTestId('model-picker-dropdown')).not.toBeInTheDocument());
  });
});

describe('chat ModelPicker trigger tooltip (PAN-6168)', () => {
  beforeEach(() => {
    localStorage.clear();
    installFetchMock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sets the trigger title to the full model label', () => {
    render(<ModelPicker value="claude-fable-5" onChange={vi.fn()} />);

    const trigger = screen.getByText('Claude Fable 5 (1M context)').closest('button');
    expect(trigger).toHaveAttribute('title', 'Claude Fable 5 (1M context)');
  });

  it('renders no pickerLabelCompact span without collapsible (model-short-name.ac4)', () => {
    render(<ModelPicker value="claude-fable-5" onChange={vi.fn()} />);

    const trigger = screen.getByText('Claude Fable 5 (1M context)').closest('button');
    expect(trigger?.querySelector('span[aria-hidden="true"]')).toBeNull();
  });

  it('with collapsible, titles "Model: <full label>" and shows the short name (model-short-name.ac3)', () => {
    render(<ModelPicker value="claude-opus-5-5" onChange={vi.fn()} collapsible />);

    const trigger = screen.getByText('Claude Opus 5.5 (1M context)').closest('button');
    expect(trigger).toHaveAttribute('title', 'Model: Claude Opus 5.5 (1M context)');
    const compact = trigger?.querySelector('span[aria-hidden="true"]');
    expect(compact).toHaveTextContent('Opus 5.5');
  });
});

describe('FALLBACK_GROUPS (PAN-8044)', () => {
  it('lists only models of the page catalog, and none that is deprecated', () => {
    const ids = FALLBACK_GROUPS.flatMap((group) => group.models.map((model) => model.id));
    expect(ids.length).toBeGreaterThan(0);
    // A dated Anthropic id is the same model as its undated catalog entry.
    expect(ids.filter((id) => !findModelDef(id.replace(/-\d{8}$/, '')) && !id.startsWith('kimi-code/'))).toEqual([]);
    expect(ids.filter((id) => Object.hasOwn(MODEL_DEPRECATIONS, id))).toEqual([]);
  });
});

describe('chat ModelPicker while a gateway is still being asked (PAN-8267)', () => {
  const LATE = 'custom:acme/late';
  const LIST = '/api/settings/available-models';
  const list = (...custom: string[]) => ({
    anthropic: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', costPer1MTokens: 15 }],
    openai: [{ id: 'gpt-5.5', name: 'GPT-5.5', costPer1MTokens: 1 }],
    custom: custom.map((id) => ({ id, name: `Row ${id}`, baseName: `Row ${id}`, costPer1MTokens: null })),
  });
  const incomplete = () => Response.json(list(), { headers: { 'x-overdeck-gateways-pending': '1' } });
  /** The model list requests in their order; the other requests answer at once. */
  let lists: Array<{ url: string; answer: (response: Response) => Promise<void> }>;
  const wait = () => lists.find((request) => request.url.endsWith('?wait=gateways'))!;
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const asked = async (count: number) => { await waitFor(() => expect(lists).toHaveLength(count)); };

  beforeEach(() => {
    localStorage.clear();
    lists = [];
    applyDefaultConversationModel('claude-sonnet-4-6');
    installFetchMock();
    const others = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('claude-auth')) return Promise.resolve(Response.json({}));
      if (!url.startsWith(LIST)) return others(input, init);
      return new Promise<Response>((resolve) => {
        lists.push({ url, answer: async (response) => { resolve(response); await settle(); } });
      });
    }));
    invalidateAvailableModelsCache();
  });
  afterEach(async () => {
    // The wait is module state: end it, so that the next test starts without one.
    for (const request of lists) await request.answer(Response.json(list()));
    vi.unstubAllGlobals();
  });

  const picked = vi.fn();
  function Composer({ initial = 'claude-sonnet-4-6' }: { initial?: string }) {
    const [model, setModel] = useState(initial);
    return (
      <>
        <output data-testid="model">{model}</output>
        <ModelPicker value={model} onChange={(next, levels) => { picked(next, levels); setModel(next); }} />
      </>
    );
  }
  beforeEach(() => { picked.mockClear(); });
  const model = () => screen.getByTestId('model').textContent;

  it('shows the late rows in the chat picker and in a shared one, with one more request, and selects nothing again', async () => {
    function Shared() {
      return <ModelSelect value={LATE} onChange={() => {}} groups={useAvailableModels().groups} label="Role model" />;
    }
    localStorage.setItem('conv-composer-model', 'gpt-5.5');
    render(<><Composer /><Shared /></>);
    await asked(1);
    await lists[0]!.answer(incomplete());
    expect(picked.mock.calls).toEqual([['gpt-5.5', []]]);
    await asked(2);
    await wait().answer(Response.json(list(LATE)));
    await asked(3);
    await lists[2]!.answer(Response.json(list(LATE)));
    expect(await screen.findByRole('button', { name: new RegExp(`^Row ${LATE}`) })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /GPT-5\.5/ }));
    expect(screen.getAllByRole('button', { name: new RegExp(`Row ${LATE}`) })).toHaveLength(2);
    expect(picked).toHaveBeenCalledTimes(1);
    expect(lists).toHaveLength(3);
  });

  it('keeps the list and the model in both pickers when a refresh fails', async () => {
    function Shared() {
      return <ModelSelect value={LATE} onChange={() => {}} groups={useAvailableModels().groups} label="Role model" />;
    }
    localStorage.setItem('conv-composer-model', LATE);
    render(<><Composer /><Shared /></>);
    await asked(1);
    await lists[0]!.answer(Response.json(list(LATE)));
    act(() => modelCatalogChanged());
    await asked(2);
    await lists[1]!.answer(new Response('no', { status: 500 }));
    expect(screen.getAllByRole('button', { name: new RegExp(`Row ${LATE}`) })).toHaveLength(2);
    expect(model()).toBe(LATE);
    expect(useNewConversationDefaults.getState().model).toBe(LATE);
    expect(picked).toHaveBeenCalledTimes(1);
  });

  it('selects the stored model once, also when a refresh overtakes the first load', async () => {
    localStorage.setItem('conv-composer-model', 'gpt-5.5');
    render(<Composer />);
    await asked(1);
    act(() => modelCatalogChanged());
    await asked(2);
    await lists[1]!.answer(Response.json(list()));
    expect(picked.mock.calls).toEqual([['gpt-5.5', []]]);
    await lists[0]!.answer(Response.json(list(LATE)));
    act(() => modelCatalogChanged());
    await asked(3);
    await lists[2]!.answer(Response.json(list()));
    expect(picked).toHaveBeenCalledTimes(1);
  });

  it('keeps a stored model that the gateway turns out to have', async () => {
    localStorage.setItem('conv-composer-model', LATE);
    render(<Composer />);
    await asked(1);
    await lists[0]!.answer(incomplete());
    expect(model()).toBe(LATE);
    expect(useNewConversationDefaults.getState().model).toBe(LATE);
    await wait().answer(Response.json(list(LATE)));
    // Before the pickers have read again.
    expect(model()).toBe(LATE);
    expect(useNewConversationDefaults.getState().model).toBe(LATE);
    await asked(3);
    await lists[2]!.answer(Response.json(list(LATE)));
    expect(model()).toBe(LATE);
    expect(useNewConversationDefaults.getState().model).toBe(LATE);
    expect(picked).toHaveBeenCalledTimes(1);
  });

  it('goes to the default once when the gateway does not have the stored model', async () => {
    localStorage.setItem('conv-composer-model', LATE);
    render(<Composer />);
    await asked(1);
    await lists[0]!.answer(incomplete());
    expect(model()).toBe(LATE);
    await wait().answer(Response.json(list()));
    expect(picked.mock.calls.map(([id]) => id)).toEqual([LATE, 'claude-sonnet-4-6']);
    expect(useNewConversationDefaults.getState().model).toBe('claude-sonnet-4-6');
    expect(lists).toHaveLength(2);
  });

  it('leaves a model that the user picked meanwhile', async () => {
    localStorage.setItem('conv-composer-model', LATE);
    render(<Composer />);
    await asked(1);
    await lists[0]!.answer(incomplete());
    await userEvent.click(screen.getByRole('button', { name: new RegExp(LATE) }));
    await userEvent.click(screen.getByRole('button', { name: /GPT-5\.5/ }));
    expect(model()).toBe('gpt-5.5');
    await wait().answer(Response.json(list()));
    expect(model()).toBe('gpt-5.5');
    expect(picked.mock.calls.map(([id]) => id)).toEqual([LATE, 'gpt-5.5']);
  });
});
