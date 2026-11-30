/**
 * PAN-5695: mergeConfigs gives each result its own API key and tracker key maps, so a key removed
 * from config.yaml is gone on the next load instead of lingering in the shared defaults.
 */
import { describe, expect, it } from 'vitest';
import { mergeConfigs } from '../merge.js';

describe('mergeConfigs key maps (PAN-5695)', () => {
  it('drops an API key and a tracker token removed from the config on the next merge', () => {
    const first = mergeConfigs({ api_keys: { openai: 'sk-first', openrouter: 'sk-or' }, tracker_keys: { github: 'ghp-first' } }).config;
    expect(first.apiKeys.openai).toBe('sk-first');
    const second = mergeConfigs({ api_keys: { openrouter: 'sk-or' }, tracker_keys: {} }).config;
    expect(second.apiKeys.openai).toBeUndefined();
    expect(second.trackerKeys.github).toBeUndefined();
    expect(second.apiKeys).not.toBe(first.apiKeys);
  });
});
