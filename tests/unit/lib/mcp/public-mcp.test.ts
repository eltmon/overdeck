/**
 * PAN-4947 WI-1: the public MCP switch — global-only cached read that fails closed,
 * the comment-preserving write door, the exact raw-path surface match, and the
 * D-10 Funnel commands.
 */
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  invalidatePublicMcpConfig,
  isPublicIngressOpen,
  isPublicMcpEnabled,
  isPublicMcpRelayEnabled,
  isPublicMcpSharedEnabled,
  publicMcpFunnelCommands,
  publicMcpFunnelOffCommands,
  publicMcpRelayHostname,
  publicMcpSharedAutoApprove,
  publicMcpSurface,
} from '../../../../src/lib/mcp/public-mcp.js';
import { savePublicMcpEnabled, savePublicMcpRelay } from '../../../../src/lib/mcp/public-mcp-write.js';

let home: string;
const originalHome = process.env.OVERDECK_HOME;
const configPath = () => join(home, 'config.yaml');

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-4947-public-mcp-'));
  process.env.OVERDECK_HOME = home;
  invalidatePublicMcpConfig();
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  invalidatePublicMcpConfig();
  await rm(home, { recursive: true, force: true });
});

describe('isPublicMcpEnabled', () => {
  it('is false with no config.yaml', () => {
    expect(isPublicMcpEnabled()).toBe(false);
  });

  it('is true when mcp.public.enabled is true', async () => {
    await writeFile(configPath(), 'mcp:\n  public:\n    enabled: true\n');
    expect(isPublicMcpEnabled()).toBe(true);
  });

  it('is false for unparsable YAML', async () => {
    await writeFile(configPath(), 'mcp: [unclosed\n  public: {\n');
    expect(isPublicMcpEnabled()).toBe(false);
  });

  it('is false for a non-boolean value', async () => {
    await writeFile(configPath(), 'mcp:\n  public:\n    enabled: "yes"\n');
    expect(isPublicMcpEnabled()).toBe(false);
  });

  it('keeps the cached value until invalidatePublicMcpConfig()', async () => {
    await writeFile(configPath(), 'mcp:\n  public:\n    enabled: true\n');
    expect(isPublicMcpEnabled()).toBe(true);
    await writeFile(configPath(), 'mcp:\n  public:\n    enabled: false\n');
    expect(isPublicMcpEnabled()).toBe(true);
    invalidatePublicMcpConfig();
    expect(isPublicMcpEnabled()).toBe(false);
  });
});

describe('savePublicMcpEnabled', () => {
  it('keeps other keys and comments, writes 0600, and needs no manual invalidate', async () => {
    const original = '# operator notes\nui:\n  theme: dark # keep me\n';
    await writeFile(configPath(), original, { mode: 0o600 });
    expect(isPublicMcpEnabled()).toBe(false);

    await savePublicMcpEnabled(true);

    const text = await readFile(configPath(), 'utf8');
    expect(text.startsWith(original)).toBe(true);
    expect(text.slice(original.length)).toBe('mcp:\n  public:\n    enabled: true\n');
    expect((await stat(configPath())).mode & 0o777).toBe(0o600);
    expect(isPublicMcpEnabled()).toBe(true);
  });

  it('creates a missing config.yaml with mode 0600', async () => {
    await savePublicMcpEnabled(true);
    expect((await stat(configPath())).mode & 0o777).toBe(0o600);
    expect(await readFile(configPath(), 'utf8')).toBe('mcp:\n  public:\n    enabled: true\n');
  });

  it('turns the switch back off', async () => {
    await savePublicMcpEnabled(true);
    expect(isPublicMcpEnabled()).toBe(true);
    await savePublicMcpEnabled(false);
    expect(isPublicMcpEnabled()).toBe(false);
  });

  it.each(['mcp: null\n', 'mcp: "x"\n', 'mcp:\n  public: "x"\n'])('does not throw on a non-map node (%j)', async (text) => {
    await writeFile(configPath(), text);
    await expect(savePublicMcpEnabled(true)).resolves.toBeUndefined();
    expect(isPublicMcpEnabled()).toBe(true);
  });
});

const HOST = 'abcdefghijk2.mcp.overdeck.ai';

function relayYaml(opts: {
  publicEnabled: boolean;
  relayEnabled: boolean;
  hostname: string | null;
  shared?: boolean;
  sharedAutoApprove?: string;
}): string {
  const hostname = opts.hostname === null ? 'null' : JSON.stringify(opts.hostname);
  const shared = opts.shared === undefined ? '' : `      shared: ${opts.shared}\n`;
  const level = opts.sharedAutoApprove === undefined ? '' : `      shared_auto_approve: ${opts.sharedAutoApprove}\n`;
  return `mcp:\n  public:\n    enabled: ${opts.publicEnabled}\n    relay:\n      enabled: ${opts.relayEnabled}\n      hostname: ${hostname}\n${shared}${level}`;
}

describe('relay config readers (PAN-5492 W-1)', () => {
  it('reads the relay hostname lowercased, and an invalid one as null', async () => {
    await writeFile(configPath(), relayYaml({ publicEnabled: true, relayEnabled: true, hostname: 'ABCDEFGHIJK2.mcp.overdeck.ai' }));
    expect(publicMcpRelayHostname()).toBe(HOST);
    expect(isPublicMcpRelayEnabled()).toBe(true);

    await writeFile(configPath(), relayYaml({ publicEnabled: true, relayEnabled: true, hostname: 'evil.example' }));
    invalidatePublicMcpConfig();
    expect(publicMcpRelayHostname()).toBeNull();
  });

  it('reads everything off with no config.yaml or unparsable YAML', async () => {
    expect(isPublicMcpRelayEnabled()).toBe(false);
    expect(publicMcpRelayHostname()).toBeNull();
    await writeFile(configPath(), 'mcp: [unclosed\n');
    invalidatePublicMcpConfig();
    expect(isPublicIngressOpen('relay')).toBe(false);
    expect(isPublicIngressOpen('funnel')).toBe(false);
  });

  it.each([
    [{ publicEnabled: true, relayEnabled: true, hostname: HOST }, true],
    [{ publicEnabled: false, relayEnabled: true, hostname: HOST }, false],
    [{ publicEnabled: true, relayEnabled: false, hostname: HOST }, false],
    [{ publicEnabled: true, relayEnabled: true, hostname: null }, false],
    [{ publicEnabled: true, relayEnabled: true, hostname: 'evil.example' }, false],
  ])('isPublicIngressOpen(relay) for %j is %s', async (opts, open) => {
    await writeFile(configPath(), relayYaml(opts));
    expect(isPublicIngressOpen('relay')).toBe(open);
  });

  it('isPublicIngressOpen(funnel) follows mcp.public.enabled only', async () => {
    await writeFile(configPath(), relayYaml({ publicEnabled: true, relayEnabled: false, hostname: null }));
    expect(isPublicIngressOpen('funnel')).toBe(true);
    await writeFile(configPath(), relayYaml({ publicEnabled: false, relayEnabled: true, hostname: HOST }));
    invalidatePublicMcpConfig();
    expect(isPublicIngressOpen('funnel')).toBe(false);
  });
});

describe('savePublicMcpRelay (PAN-5492 W-1)', () => {
  it('enabling writes both switches and the hostname and keeps an unrelated comment', async () => {
    const original = '# operator notes\nui:\n  theme: dark # keep me\n';
    await writeFile(configPath(), original, { mode: 0o600 });

    await savePublicMcpRelay({ enabled: true, hostname: 'ABCDEFGHIJK2.mcp.overdeck.ai' });

    const text = await readFile(configPath(), 'utf8');
    expect(text.startsWith(original)).toBe(true);
    expect(text).toContain('theme: dark # keep me');
    expect(isPublicMcpEnabled()).toBe(true);
    expect(isPublicMcpRelayEnabled()).toBe(true);
    expect(publicMcpRelayHostname()).toBe(HOST);
    expect(isPublicIngressOpen('relay')).toBe(true);
    expect((await stat(configPath())).mode & 0o777).toBe(0o600);
  });

  it('disabling keeps the hostname and mcp.public.enabled', async () => {
    await savePublicMcpRelay({ enabled: true, hostname: HOST });
    await savePublicMcpRelay({ enabled: false });
    expect(isPublicMcpRelayEnabled()).toBe(false);
    expect(publicMcpRelayHostname()).toBe(HOST);
    expect(isPublicMcpEnabled()).toBe(true);
    expect(isPublicIngressOpen('relay')).toBe(false);
  });

  it('rejects an invalid hostname and leaves the file unchanged', async () => {
    const original = '# keep\nmcp:\n  public:\n    enabled: false\n';
    await writeFile(configPath(), original);
    await expect(savePublicMcpRelay({ enabled: true, hostname: 'evil.example' })).rejects.toThrow('invalid relay hostname');
    expect(await readFile(configPath(), 'utf8')).toBe(original);
    expect(isPublicMcpEnabled()).toBe(false);
  });

  it.each(['mcp:\n  public:\n    relay: "x"\n', 'mcp:\n  public: null\n'])('does not throw on a non-map node (%j)', async (text) => {
    await writeFile(configPath(), text);
    await expect(savePublicMcpRelay({ enabled: true, hostname: HOST })).resolves.toBeUndefined();
    expect(isPublicIngressOpen('relay')).toBe(true);
  });
});

describe('publicMcpSurface', () => {
  it('matches the raw path before the query', () => {
    expect(publicMcpSurface('POST', '/mcp?x=1')).toBe('POST /mcp');
    expect(publicMcpSurface('GET', '/oauth/mcp/authorize/status#frag')).toBe('GET /oauth/mcp/authorize/status');
  });

  it('matches the bot task file link with its token, never a sub-path (PAN-6363)', () => {
    expect(publicMcpSurface('GET', '/mcp/bot-file?t=abc')).toBe('GET /mcp/bot-file');
    expect(publicMcpSurface('GET', '/mcp/bot-file/abc')).toBeNull();
    expect(publicMcpSurface('POST', '/mcp/bot-file?t=abc')).toBeNull();
  });

  it.each([
    ['POST', '/mcp/'],
    ['POST', '//mcp'],
    ['POST', '/api/../mcp'],
    ['POST', '/%6Dcp'],
    ['GET', '/mcp'],
    ['POST', 'http://h/mcp'],
  ])('returns null for %s %s', (method, url) => {
    expect(publicMcpSurface(method, url)).toBeNull();
  });
});

describe('Funnel commands', () => {
  it('publishes the three mounts on port 8443', () => {
    expect(publicMcpFunnelCommands(4000)).toEqual([
      'tailscale funnel --bg --https=8443 --set-path=/mcp http://127.0.0.1:4000/mcp',
      'tailscale funnel --bg --https=8443 --set-path=/.well-known http://127.0.0.1:4000/.well-known',
      'tailscale funnel --bg --https=8443 --set-path=/oauth http://127.0.0.1:4000/oauth',
    ]);
  });

  it('turns the three mounts off', () => {
    expect(publicMcpFunnelOffCommands()).toEqual([
      'tailscale funnel --https=8443 --set-path=/mcp off',
      'tailscale funnel --https=8443 --set-path=/.well-known off',
      'tailscale funnel --https=8443 --set-path=/oauth off',
    ]);
  });
});

describe('shared address config (PAN-6240)', () => {
  it.each([
    [{ publicEnabled: true, relayEnabled: true, hostname: HOST, shared: true }, true],
    [{ publicEnabled: true, relayEnabled: true, hostname: HOST, shared: false }, false],
    [{ publicEnabled: true, relayEnabled: true, hostname: HOST }, false],
    [{ publicEnabled: false, relayEnabled: true, hostname: HOST, shared: true }, false],
    [{ publicEnabled: true, relayEnabled: false, hostname: HOST, shared: true }, false],
    [{ publicEnabled: true, relayEnabled: true, hostname: null, shared: true }, false],
  ])('isPublicIngressOpen(gateway) for %j is %s', async (opts, open) => {
    await writeFile(configPath(), relayYaml(opts));
    expect(isPublicIngressOpen('gateway')).toBe(open);
  });

  it('the shared switch does not change relay or funnel admission', async () => {
    await writeFile(configPath(), relayYaml({ publicEnabled: true, relayEnabled: true, hostname: HOST, shared: false }));
    expect(isPublicIngressOpen('relay')).toBe(true);
    expect(isPublicIngressOpen('funnel')).toBe(true);
  });

  it('reads the shared switch and the standing-approval level', async () => {
    expect(isPublicMcpSharedEnabled()).toBe(false);
    expect(publicMcpSharedAutoApprove()).toBeNull();
    await writeFile(
      configPath(),
      relayYaml({ publicEnabled: true, relayEnabled: true, hostname: HOST, shared: true, sharedAutoApprove: 'message' }),
    );
    invalidatePublicMcpConfig();
    expect(isPublicMcpSharedEnabled()).toBe(true);
    expect(publicMcpSharedAutoApprove()).toBe('message');
  });

  it('reads an approve standing-approval level as null', async () => {
    await writeFile(configPath(), relayYaml({ publicEnabled: true, relayEnabled: true, hostname: HOST, sharedAutoApprove: 'approve' }));
    expect(publicMcpSharedAutoApprove()).toBeNull();
  });

  it('savePublicMcpRelay writes shared only when given', async () => {
    await savePublicMcpRelay({ enabled: true, hostname: HOST, shared: true });
    expect(isPublicMcpSharedEnabled()).toBe(true);
    expect(isPublicIngressOpen('gateway')).toBe(true);

    await savePublicMcpRelay({ enabled: false });
    expect(isPublicMcpSharedEnabled()).toBe(true);
    expect(isPublicIngressOpen('gateway')).toBe(false);

    await savePublicMcpRelay({ enabled: true });
    expect(isPublicIngressOpen('gateway')).toBe(true);

    await savePublicMcpRelay({ shared: false });
    expect(isPublicMcpSharedEnabled()).toBe(false);
    expect(isPublicMcpRelayEnabled()).toBe(true);
    expect(isPublicIngressOpen('relay')).toBe(true);
    expect(isPublicIngressOpen('gateway')).toBe(false);
  });

  it('savePublicMcpRelay keeps a hand-set shared_auto_approve', async () => {
    await writeFile(configPath(), relayYaml({ publicEnabled: true, relayEnabled: true, hostname: HOST, sharedAutoApprove: 'read' }));
    await savePublicMcpRelay({ shared: true });
    expect(await readFile(configPath(), 'utf8')).toContain('shared_auto_approve: read');
    expect(publicMcpSharedAutoApprove()).toBe('read');
  });
});
