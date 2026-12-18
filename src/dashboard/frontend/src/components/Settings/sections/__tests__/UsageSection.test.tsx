import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SettingsConfig } from '../../types';
import { useDashboardStore } from '../../../../lib/store';
import { PlanUsageWidget } from '../../../plan-usage/PlanUsageWidget';
import { PLAN_USAGE_PREFS_KEY } from '../../../plan-usage/usePlanUsagePrefs';
import { antigravityProvider, copilotConsentProvider, cursorProvider, deepseekProvider, kimiProvider, mixedSnapshot, s2Provider, snapshot } from '../../../plan-usage/__tests__/fixtures';
import { usageSetup } from './usageSetupFixture';
import { SETTINGS_NAV_ITEMS } from '../../settingsPageConstants';
import { UsageSection } from '../UsageSection';

// PAN-6054 WI-17: Settings → Usage.

// PAN-6057: the fallback model picker loads models over the network; a stub keeps these tests offline.
vi.mock('../../../shared/ModelPicker', () => ({
  useAvailableModels: () => ({ groups: [] }),
  ModelSelect: ({ value, onChange }: { value: string; onChange: (id: string) => void }) => (
    <button type="button" data-testid="model-picker-stub" onClick={() => onChange('claude-sonnet-5-5')}>{value || 'Choose'}</button>
  ),
}));

function settings(usage?: SettingsConfig['usage']): SettingsConfig {
  return {
    models: {
      providers: {
        anthropic: true, openai: false, google: false, minimax: false, zai: false,
        kimi: false, mimo: false, openrouter: false, nous: false, dashscope: false,
      },
    },
    api_keys: {},
    ...(usage ? { usage } : {}),
  };
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  vi.stubGlobal('ResizeObserver', undefined);
  useDashboardStore.setState({ planUsage: mixedSnapshot() });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.removeItem(PLAN_USAGE_PREFS_KEY);
  useDashboardStore.setState({ planUsage: null });
});

describe('UsageSection (PAN-6054)', () => {
  it('stores Remaining in the viewer prefs', () => {
    render(<UsageSection formData={settings()} onSettingsChange={vi.fn()} />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Show percentages as' })).getByRole('radio', { name: 'Remaining' }));
    expect(JSON.parse(window.localStorage.getItem(PLAN_USAGE_PREFS_KEY)!).unit).toBe('left');
  });

  it('hides an unchecked provider from the sidebar widget', () => {
    render(
      <>
        <UsageSection formData={settings()} onSettingsChange={vi.fn()} />
        <PlanUsageWidget collapsed={false} />
      </>,
    );
    expect(screen.getByTestId('plan-usage-chip-codex')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Codex' }));
    expect(screen.queryByTestId('plan-usage-chip-codex')).toBeNull();
    expect(screen.getByTestId('plan-usage-chip-claude')).toBeInTheDocument();
  });

  it('saves the refresh interval and Claude polling through onSettingsChange', () => {
    const onSettingsChange = vi.fn();
    render(<UsageSection formData={settings({ claude_polling: true, refresh_minutes: 5 })} onSettingsChange={onSettingsChange} />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Refresh every' })).getByRole('radio', { name: '15 min' }));
    expect(onSettingsChange.mock.calls[0]![0].usage).toEqual({ claude_polling: true, refresh_minutes: 15 });
    const toggle = screen.getByRole('switch', { name: 'Check Claude usage from the server' });
    fireEvent.click(toggle);
    expect(onSettingsChange.mock.calls[1]![0].usage.claude_polling).toBe(false);
    // Keyboard-operable: focusable, toggles on Space.
    expect(toggle).toHaveAttribute('tabindex', '0');
    fireEvent.keyDown(toggle, { key: ' ' });
    expect(onSettingsChange.mock.calls[2]![0].usage.claude_polling).toBe(false);
  });

  it('turns the reset-credit confirmation off and on in the viewer prefs (PAN-6058)', () => {
    render(<UsageSection formData={settings()} onSettingsChange={vi.fn()} />);
    const toggle = screen.getByRole('switch', { name: 'Ask before using a Codex reset credit' });
    fireEvent.click(toggle);
    expect(JSON.parse(window.localStorage.getItem(PLAN_USAGE_PREFS_KEY)!).confirmResetCredit).toBe(false);
    fireEvent.click(toggle);
    expect(JSON.parse(window.localStorage.getItem(PLAN_USAGE_PREFS_KEY)!).confirmResetCredit).toBe(true);
  });

  it('lists Usage in the settings navigation before Currency', () => {
    const ids = SETTINGS_NAV_ITEMS.map((item) => item.id);
    expect(ids.indexOf('usage')).toBe(ids.indexOf('currency') - 1);
  });
});

// PAN-6057 WI-27
describe('UsageSection limit settings (PAN-6057)', () => {
  it('shows the When a limit is near or reached card with six controls (settings-ui.ac1)', () => {
    render(<UsageSection formData={settings()} onSettingsChange={vi.fn()} />);
    const card = screen.getByTestId('usage-limit-settings');
    expect(within(card).getByText('When a limit is near or reached')).toBeInTheDocument();
    expect(within(card).getByLabelText('Near-limit warning')).toHaveValue(80);
    expect(within(card).getByRole('switch', { name: 'Notify me near a limit' })).toBeInTheDocument();
    expect(within(card).getByRole('switch', { name: 'Continue after a limit resets' })).toBeInTheDocument();
    expect(within(card).getByRole('switch', { name: 'Snooze limited conversations until reset' })).toBeInTheDocument();
    expect(within(card).getByTestId('fallback-model-setting')).toBeInTheDocument();
    expect(within(card).getByRole('radiogroup', { name: 'Compact idle conversations' })).toBeInTheDocument();
  });

  it('saves a new near-limit warning (settings-ui.ac2)', () => {
    const onChange = vi.fn();
    render(<UsageSection formData={settings()} onSettingsChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Near-limit warning'), { target: { value: '85' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ usage: expect.objectContaining({ warn_percent: 85 }) }), { debounce: true });
    onChange.mockClear();
    fireEvent.change(screen.getByLabelText('Near-limit warning'), { target: { value: '120' } });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('turns the fallback model off (settings-ui.ac3)', () => {
    const onChange = vi.fn();
    render(<UsageSection formData={settings({ fallback_model: 'gpt-5.6' })} onSettingsChange={onChange} />);
    fireEvent.click(within(screen.getByTestId('fallback-model-setting')).getByRole('button', { name: 'Off' }));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ usage: expect.objectContaining({ fallback_model: null }) }), undefined);
  });

  it('turns the composer limits readout off in the viewer prefs (settings-ui.ac4)', () => {
    render(<UsageSection formData={settings()} onSettingsChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Limits readout in the composer' }));
    expect(JSON.parse(window.localStorage.getItem(PLAN_USAGE_PREFS_KEY)!).composerReadout).toBe(false);
  });

  it('saves the idle compaction mode', () => {
    const onChange = vi.fn();
    render(<UsageSection formData={settings()} onSettingsChange={onChange} />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Compact idle conversations' })).getByRole('radio', { name: 'Before the cache expires' }));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ usage: expect.objectContaining({ idle_compaction: 'before_cache_expiry' }) }), undefined);
  });

  it('saves a picked fallback model', () => {
    const onChange = vi.fn();
    render(<UsageSection formData={settings()} onSettingsChange={onChange} />);
    fireEvent.click(screen.getByTestId('model-picker-stub'));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ usage: expect.objectContaining({ fallback_model: 'claude-sonnet-5-5' }) }), undefined);
  });
});
describe('UsageSection S2 (PAN-6055)', () => {
  it('lists every snapshot provider in the widget list and the access list from the setup route', async () => {
    const twelve = snapshot([
      ...mixedSnapshot().providers,
      kimiProvider(),
      s2Provider('grok', 'Grok', []),
      s2Provider('zai', 'z.ai', []),
      s2Provider('opencode-go', 'OpenCode Go', []),
      cursorProvider(),
      copilotConsentProvider(),
      s2Provider('minimax', 'MiniMax', []),
      deepseekProvider(),
      antigravityProvider(),
      s2Provider('muse', 'Muse', []),
    ]);
    useDashboardStore.setState({ planUsage: twelve });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(usageSetup())));
    render(<UsageSection formData={settings()} onSettingsChange={vi.fn()} />);
    expect(within(screen.getByTestId('usage-widget-providers')).getAllByRole('checkbox')).toHaveLength(12);
    const access = await screen.findByTestId('usage-access-list');
    // Every provider has an access row, Antigravity included since PAN-6434.
    expect(within(access).getAllByRole('radiogroup')).toHaveLength(12);
  });

  it('saves the z.ai host through onSettingsChange', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(usageSetup())));
    const onSettingsChange = vi.fn();
    render(<UsageSection formData={settings({ claude_polling: true, refresh_minutes: 5 })} onSettingsChange={onSettingsChange} />);
    fireEvent.click(within(await screen.findByTestId('usage-credential-zai')).getByRole('radio', { name: 'bigmodel.cn' }));
    expect(onSettingsChange.mock.calls.at(-1)![0].usage).toEqual({ claude_polling: true, refresh_minutes: 5, zai_site: 'bigmodel' });
  });

  it('says why the access, keys and sources blocks are missing when the setup read fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'untrusted origin' }, { status: 403 })));
    render(<UsageSection formData={settings()} onSettingsChange={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded: untrusted origin');
    expect(screen.queryByTestId('usage-access-list')).toBeNull();
  });
});

