/**
 * PAN-8570: a provider that Settings can enable has rows in the model pickers, or a written reason why not.
 * The pickers read `getAvailableModelsApi`, so a provider without a list there can be set up and never picked.
 */
import { describe, expect, it } from 'vitest';
import { CONFIGURABLE_PROVIDERS } from '../configurable-providers.js';
import { getAvailableModelsApi } from '../settings-model-catalog.js';

const FROM_THE_TOOL = 'Its rows come from the installed, signed-in tool, so the list is empty without it.';
const EXCEPTIONS: ReadonlyArray<{ provider: string; reason: string }> = [
  { provider: 'openrouter', reason: 'The pickers show the favorites from /api/settings/openrouter/models.' },
  { provider: 'opencode', reason: FROM_THE_TOOL },
  { provider: 'opencode-go', reason: FROM_THE_TOOL },
  { provider: 'grok', reason: FROM_THE_TOOL },
];

/** Providers without a picker row and without a reason, and reasons that are not needed or not written. */
function pickerGaps(providers: readonly string[], lists: Record<string, readonly unknown[]>): { missing: string[]; unneeded: string[] } {
  const hasRows = (provider: string) => (lists[provider]?.length ?? 0) > 0;
  const excused = new Set(EXCEPTIONS.filter(({ reason }) => reason.trim() !== '').map(({ provider }) => provider));
  return {
    missing: providers.filter((provider) => !hasRows(provider) && !excused.has(provider)),
    unneeded: EXCEPTIONS.map(({ provider }) => provider).filter((provider) => !providers.includes(provider) || hasRows(provider)),
  };
}

describe('every provider that Settings can enable has picker rows (PAN-8570)', () => {
  it('or a written reason why not, and no reason that is not needed', () => {
    expect(pickerGaps(CONFIGURABLE_PROVIDERS, getAvailableModelsApi())).toEqual({ missing: [], unneeded: [] });
  });

  it('names xai for a list without it', () => {
    const { xai: _xai, ...withoutXai } = getAvailableModelsApi();
    expect(pickerGaps(CONFIGURABLE_PROVIDERS, withoutXai).missing).toEqual(['xai']);
  });

  it('names a reason that is not needed', () => {
    const lists = { ...getAvailableModelsApi(), grok: [{ id: 'grok/grok-4.7' }] };
    expect(pickerGaps(CONFIGURABLE_PROVIDERS, lists).unneeded).toEqual(['grok']);
  });
});
