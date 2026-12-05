/** PAN-6057 WI-26: the fallback-model banner above a new conversation's draft. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PlanUsageSnapshot } from '@overdeck/contracts';
import { useDashboardStore } from '../../../lib/store';
import { FallbackModelNotice } from '../FallbackModelNotice';
import { invalidateAvailableModelsCache, type Harness } from '../../shared/ModelPicker';

function snapshot(resetsAt: string): PlanUsageSnapshot {
  const account = (id: string, limitReached: boolean) => ({
    key: `${id}:native`, provider: id, label: id, email: null, isNative: true, plan: null, status: 'ok' as const, error: null, stale: false,
    source: 'oauth' as const, checkedAt: null, lastGoodAt: null, credits: null, breakdown: [], routingRank: null,
    windows: [{ id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: limitReached ? 100 : 5, resetsAt, windowMinutes: 10080, modelScope: null, limitReached }],
  });
  return {
    generatedAt: new Date().toISOString(), refreshMinutes: 5, claudePolling: true,
    providers: (['claude', 'codex'] as const).map((id) => ({ id, name: id, plan: null, planLong: null, manageUsageUrl: null, activeAccountKey: `${id}:native`, accounts: [account(id, id === 'claude')] })),
  };
}

let seen: string[];
function Draft() {
  const [model, setModel] = useState('claude-opus-5-5');
  seen.push(model);
  return (
    <>
      <FallbackModelNotice model={model} harness="claude-code" onModelChange={setModel} />
      <span data-testid="draft-model">{model}</span>
    </>
  );
}

function renderDraft() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><Draft /></QueryClientProvider>);
}

const inTwoDays = () => new Date(Date.now() + 2 * 86_400_000).toISOString();

beforeEach(() => {
  seen = [];
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ usage: { fallback_model: 'gpt-5.6' } })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  useDashboardStore.setState({ planUsage: null } as Parameters<typeof useDashboardStore.setState>[0]);
});

describe('FallbackModelNotice (PAN-6057)', () => {
  it('switches the draft to the fallback and says why, with the reset clock (fallback-notice.ac1)', async () => {
    useDashboardStore.setState({ planUsage: snapshot(inTwoDays()) } as Parameters<typeof useDashboardStore.setState>[0]);
    renderDraft();
    expect(await screen.findByText('Using gpt-5.6')).toBeInTheDocument();
    expect(screen.getByTestId('fallback-model-notice')).toHaveTextContent(/Claude is out of usage for claude-opus-5-5 \(Weekly\) · resets /);
    expect(screen.getByTestId('draft-model')).toHaveTextContent('gpt-5.6');
  });

  it('goes back to the default and closes (fallback-notice.ac2)', async () => {
    useDashboardStore.setState({ planUsage: snapshot(inTwoDays()) } as Parameters<typeof useDashboardStore.setState>[0]);
    renderDraft();
    fireEvent.click(await screen.findByRole('button', { name: 'Use claude-opus-5-5' }));
    expect(screen.getByTestId('draft-model')).toHaveTextContent('claude-opus-5-5');
    expect(screen.queryByTestId('fallback-model-notice')).toBeNull();
  });

  it('stays dismissed for the same provider and reset and returns for a new reset (fallback-notice.ac3)', async () => {
    const reset = inTwoDays();
    useDashboardStore.setState({ planUsage: snapshot(reset) } as Parameters<typeof useDashboardStore.setState>[0]);
    const first = renderDraft();
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('fallback-model-notice')).toBeNull();
    first.unmount();

    const second = renderDraft();
    await waitFor(() => expect(screen.getByTestId('draft-model')).toHaveTextContent('gpt-5.6'));
    expect(screen.queryByTestId('fallback-model-notice')).toBeNull();
    second.unmount();

    useDashboardStore.setState({ planUsage: snapshot(new Date(Date.parse(reset) + 86_400_000).toISOString()) } as Parameters<typeof useDashboardStore.setState>[0]);
    renderDraft();
    expect(await screen.findByTestId('fallback-model-notice')).toBeInTheDocument();
  });

  it('puts the fallback back once when the picker re-selects the default after loading', async () => {
    useDashboardStore.setState({ planUsage: snapshot(inTwoDays()) } as Parameters<typeof useDashboardStore.setState>[0]);
    let reset: (() => void) | null = null;
    function PickerDraft() {
      const [model, setModel] = useState('claude-opus-5-5');
      reset = () => setModel('claude-opus-5-5');
      return (
        <>
          <FallbackModelNotice model={model} harness="claude-code" onModelChange={setModel} />
          <span data-testid="draft-model">{model}</span>
        </>
      );
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><PickerDraft /></QueryClientProvider>);
    await screen.findByText('Using gpt-5.6');
    act(() => reset!());
    await waitFor(() => expect(screen.getByTestId('draft-model')).toHaveTextContent('gpt-5.6'));
    expect(screen.getByTestId('fallback-model-notice')).toBeInTheDocument();
    // A second change is the operator's own pick.
    act(() => reset!());
    expect(screen.getByTestId('draft-model')).toHaveTextContent('claude-opus-5-5');
  });

  it('switches a dialog draft to the fallback provider harness and back with the default (review: harness)', async () => {
    useDashboardStore.setState({ planUsage: snapshot(inTwoDays()) } as Parameters<typeof useDashboardStore.setState>[0]);
    const groups = { openai: [{ id: 'gpt-5.6', name: 'GPT-5.6', costPer1MTokens: 5 }], anthropic: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', costPer1MTokens: 12 }] };
    const settings = { usage: { fallback_model: 'gpt-5.6' }, models: { providers: {}, provider_default_harnesses: { anthropic: 'claude-code', openai: 'codex' } } };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/settings/available-models') return Response.json(groups);
      if (url === '/api/settings/openrouter/models') return Response.json({ models: [], favorites: [] });
      if (url.startsWith('/api/settings/harness-policy')) return Response.json({ decisions: {} });
      return Response.json(settings);
    }));
    invalidateAvailableModelsCache();
    function DialogDraft() {
      const [model, setModel] = useState('claude-opus-5-5');
      const [harness, setHarness] = useState<Harness>('claude-code');
      return (
        <>
          <FallbackModelNotice model={model} harness={harness} onModelChange={setModel} onHarnessChange={setHarness} />
          <span data-testid="draft-model">{model}</span>
          <span data-testid="draft-harness">{harness}</span>
          <button type="button" data-testid="pick-pi" onClick={() => setHarness('pi')}>pi</button>
        </>
      );
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><DialogDraft /></QueryClientProvider>);
    await waitFor(() => expect(screen.getByTestId('draft-harness')).toHaveTextContent('codex'));
    expect(screen.getByTestId('draft-model')).toHaveTextContent('gpt-5.6');
    // A harness the operator picks afterwards is kept.
    fireEvent.click(screen.getByTestId('pick-pi'));
    await act(async () => {});
    expect(screen.getByTestId('draft-harness')).toHaveTextContent('pi');
    fireEvent.click(screen.getByRole('button', { name: 'Use claude-opus-5-5' }));
    expect(screen.getByTestId('draft-model')).toHaveTextContent('claude-opus-5-5');
    expect(screen.getByTestId('draft-harness')).toHaveTextContent('claude-code');
  });
});
