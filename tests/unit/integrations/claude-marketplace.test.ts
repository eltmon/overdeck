import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// PAN-6235 WI-4 (FR-1, NFR-3, NFR-4): the root Claude Code marketplace lists the one plugin
// and holds no version or pin, so the release flow never has to stamp a file outside integrations/.
const marketplacePath = new URL('../../../.claude-plugin/marketplace.json', import.meta.url);

describe('.claude-plugin/marketplace.json', () => {
  it('lists exactly the overdeck plugin from integrations/claude-code', () => {
    const marketplace = JSON.parse(readFileSync(marketplacePath, 'utf-8'));

    expect(marketplace.name).toBe('overdeck');
    expect(marketplace.plugins).toHaveLength(1);
    const [entry] = marketplace.plugins;
    expect(entry.name).toBe('overdeck');
    expect(entry.source).toBe('./integrations/claude-code');
    expect(existsSync(new URL(`../../../${entry.source}/.claude-plugin/plugin.json`, import.meta.url))).toBe(true);
  });

  it('holds no version and no core pin', () => {
    const text = readFileSync(marketplacePath, 'utf-8');

    expect(text).not.toContain('"version"');
    expect(text).not.toContain('@overdeck/core@');
  });
});
