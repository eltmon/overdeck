/** PAN-8103: every tool of the first start has a checked download for each platform Overdeck runs on. */
import { describe, expect, it } from 'vitest';

import { MANAGED_TOOLS, type ManagedToolPlatform } from '../../../../src/lib/managed-tools/pins.js';

const PLATFORMS: ManagedToolPlatform[] = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
const FIRST_START = ['node', 'git', 'jq', 'tmux', 'herdr'] as const;

describe('managed tool pins', () => {
  it.each(FIRST_START.flatMap((tool) => PLATFORMS.map((platform) => [tool, platform] as const)))(
    '%s has a build for %s',
    (tool, platform) => {
      expect(MANAGED_TOOLS[tool].assets[platform]?.links).toHaveProperty(tool);
    },
  );

  it('every row names https, a size, a sha256 and its own version', () => {
    for (const [tool, spec] of Object.entries(MANAGED_TOOLS)) {
      for (const [platform, asset] of Object.entries(spec.assets)) {
        const row = `${tool} ${platform}`;
        expect(asset.url, row).toMatch(/^https:\/\//);
        expect(asset.url, row).toContain(spec.version);
        expect(asset.sha256, row).toMatch(/^[0-9a-f]{64}$/);
        expect(asset.bytes, row).toBeGreaterThan(100_000);
      }
      const hashes = Object.values(spec.assets).map((asset) => asset.sha256);
      expect(new Set(hashes).size, tool).toBe(hashes.length);
    }
  });
});
