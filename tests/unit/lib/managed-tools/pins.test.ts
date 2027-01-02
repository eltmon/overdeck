/** PAN-8103: every tool of the first start has a checked download for each platform Overdeck runs on. */
import { describe, expect, it } from 'vitest';

import { MANAGED_TOOLS, managedToolAsset, type ManagedTool, type ManagedToolPlatform } from '../../../../src/lib/managed-tools/pins.js';
import { MIN_OLLAMA_VERSION } from '../../../../src/lib/ollama.js';

const PLATFORMS: ManagedToolPlatform[] = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
const FIRST_START = ['node', 'git', 'tmux', 'herdr'] as const;

describe('managed tool pins', () => {
  it.each(FIRST_START.flatMap((tool) => PLATFORMS.map((platform) => [tool, platform] as const)))(
    '%s has a build for %s',
    (tool, platform) => {
      expect(MANAGED_TOOLS[tool].assets[platform]?.links).toHaveProperty(tool);
    },
  );

  // The table of issue #8131.
  it.each<[ManagedTool, string, number, string, string]>([
    ['node', 'nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip', 37_858_374, '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc', 'node-v24.24.0-win-x64/node.exe'],
    ['git', 'github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/PortableGit-2.56.1.2-64-bit.7z.exe', 69_576_064, '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391', 'cmd/git.exe'],
    ['herdr', 'github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-windows-x86_64.zip', 10_037_141, 'd2c6c9c971c43a0bfdde8c692a9a1a7a45c3e4807cd01ae45662b4734fac1cbf', 'herdr.exe'],
    ['gh', 'github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_windows_amd64.zip', 15_420_133, 'fbf16c540c4c167fd0b55da15e52cd62ee47a36bdb54e3092583699eff301ef7', 'bin/gh.exe'],
    ['cliproxy', 'github.com/router-for-me/CLIProxyAPI/releases/download/v8.0.71/CLIProxyAPI_8.0.71_windows_amd64.zip', 26_161_733, '2abb04e065b2c399b3610a6bc19e155589dd704d6d8ea63c129917d8ebd08ca9', 'cli-proxy-api.exe'],
  ])('%s has its build for Windows', (tool, address, bytes, sha256, inner) => {
    const asset = managedToolAsset(MANAGED_TOOLS[tool], 'win32', 'x64');
    expect(asset).toMatchObject({ url: `https://${address}`, bytes, sha256, links: { [tool]: inner } });
    expect(asset?.archive).toBe(tool === 'git' ? '7z-exe' : 'zip');
  });

  // Google publishes these hashes with its release (PAN-8321).
  it.each([
    ['linux', 'x64', 'linux_x64.tar.gz', 134_345_772, '5b977614001ccb9463753b89073c78ad2a38cb1f28f411512f9f1764e8d7f597'],
    ['linux', 'arm64', 'linux_arm64.tar.gz', 123_202_706, '64e6b4a11b351e6b9a7bdd17763671cc0ed1bb49a439c2d0395d6057981b1200'],
    ['darwin', 'x64', 'mac_x64.tar.gz', 123_151_297, 'b3849ce9db530a0191da8c5ff6c4a4c58e2a31bb1fe3631dba3af107ac4c8dd5'],
    ['darwin', 'arm64', 'mac_arm64.tar.gz', 114_588_436, 'b73ec87ea168deea833c903494dfb0db6b5cbf8c0611f9525ccaabd604d801b8'],
    ['win32', 'x64', 'windows_x64.zip', 114_195_538, 'e2b0df191173af0652a2afe3e7007a5c191b1099f50161a0f724c10c0f40663c'],
  ] as const)('Antigravity has its build for %s-%s', (platform, arch, file, bytes, sha256) => {
    expect(managedToolAsset(MANAGED_TOOLS.agy, platform, arch)).toEqual({
      url: `https://github.com/google-antigravity/antigravity-cli/releases/download/1.6.7/agy_cli_${file}`,
      bytes,
      sha256,
      archive: platform === 'win32' ? 'zip' : 'tar.gz',
      links: { agy: platform === 'win32' ? 'antigravity.exe' : 'antigravity' },
    });
  });

  // The hashes of the release's own sha256sum.txt (PAN-8471).
  it.each([
    ['linux', 'x64', 'linux-amd64.tar.zst', 1_757_318_934, 'af4d3fd9162092b20626fcf1c28903d45fffe4b32a58a10343121467122a802d', 'bin/ollama'],
    ['linux', 'arm64', 'linux-arm64.tar.zst', 1_822_722_683, '9be76f2e6c315b9d60b4a4bdcf6620e91bb742ab238f0daffb71a4c8e110aaaa', 'bin/ollama'],
    ['darwin', 'x64', 'darwin.tgz', 199_141_603, '9398294c675959cbe0e01aa87682dc01efd36a38d307eaa7ce1ba4bae040ab3c', 'ollama'],
    ['darwin', 'arm64', 'darwin.tgz', 199_141_603, '9398294c675959cbe0e01aa87682dc01efd36a38d307eaa7ce1ba4bae040ab3c', 'ollama'],
    ['win32', 'x64', 'windows-amd64.zip', 1_812_044_673, '29af00634c3e9122d0c48bc4973b96b5a1fd62ce359b0a25043c36c522bfc891', 'ollama.exe'],
  ] as const)('Ollama has its build for %s-%s', (platform, arch, file, bytes, sha256, inner) => {
    expect(managedToolAsset(MANAGED_TOOLS.ollama, platform, arch)).toEqual({
      url: `https://github.com/ollama/ollama/releases/download/v0.40.26/ollama-${file}`,
      bytes,
      sha256,
      archive: { linux: 'tar.zst', darwin: 'tar.gz', win32: 'zip' }[platform],
      links: { ollama: inner },
    });
  });

  it('only PortableGit comes with an offer of its source', () => {
    const rows = Object.values(MANAGED_TOOLS).flatMap((spec) => Object.values(spec.assets)).filter((asset) => asset.sourceOffer);
    expect(rows).toEqual([MANAGED_TOOLS.git.assets['win32-x64']]);
    expect(rows[0]!.sourceOffer).toContain('LICENSE.txt');
    expect(rows[0]!.sourceOffer).toContain('https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2');
    expect(rows[0]!.sourceOffer).toContain('ask at https://github.com/eltmon/overdeck/issues');
  });

  it('the floor of Ollama is that of the launcher', () => {
    expect(MANAGED_TOOLS.ollama.minVersion).toBe(MIN_OLLAMA_VERSION);
  });

  it('every row names https, a size, a sha256 and its own version', () => {
    for (const [tool, spec] of Object.entries(MANAGED_TOOLS)) {
      for (const [platform, asset] of Object.entries(spec.assets)) {
        const row = `${tool} ${platform}`;
        expect(asset.url, row).toMatch(/^https:\/\//);
        expect(asset.url, row).toContain(spec.version);
        expect(asset.sha256, row).toMatch(/^[0-9a-f]{64}$/);
        expect(asset.bytes, row).toBeGreaterThan(100_000);
      }
      // Two platforms may share one file, so the addresses are compared and not the rows.
      const count = (field: 'url' | 'sha256') => new Set(Object.values(spec.assets).map((asset) => asset[field])).size;
      expect(count('sha256'), tool).toBe(count('url'));
    }
  });
});
