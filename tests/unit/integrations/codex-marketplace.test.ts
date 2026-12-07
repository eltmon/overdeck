import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// PAN-6235 WI-6 (FR-2, NFR-3, NFR-4): the root Codex catalog lists the one plugin, never installs
// it by default, and holds no version or pin, so the release flow stamps nothing outside integrations/.
const catalogPath = new URL('../../../.agents/plugins/marketplace.json', import.meta.url);

describe('.agents/plugins/marketplace.json', () => {
  it('lists exactly the overdeck plugin from integrations/codex', () => {
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8'));

    expect(catalog.name).toBe('overdeck');
    expect(catalog.plugins).toHaveLength(1);
    const [entry] = catalog.plugins;
    expect(entry.name).toBe('overdeck');
    expect(entry.source.path).toBe('./integrations/codex');
    expect(existsSync(new URL(`../../../${entry.source.path}/plugin.json`, import.meta.url))).toBe(true);
  });

  it('makes the plugin available, never installed by default', () => {
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8'));

    expect(catalog.plugins[0].policy.installation).toBe('AVAILABLE');
  });

  it('holds no version and no core pin', () => {
    const text = readFileSync(catalogPath, 'utf-8');

    expect(text).not.toContain('"version"');
    expect(text).not.toContain('@overdeck/core@');
  });
});
