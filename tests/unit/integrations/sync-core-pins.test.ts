import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { registrationFor, registrationLines } from '../../../src/lib/mcp/connector/connect-output.js';
import { type FakeNpmRegistry, startFakeNpmRegistry } from './fake-npm-registry.js';

// PAN-5486 W-1 (FR-1, NFR-2): one script writes every @overdeck/core pin under integrations/,
// and --check reports drift. PAN-8413: the version is the newest one npm lists that is not newer
// than the root package.json version.
const SCRIPT = new URL('../../../integrations/shared/sync-core-pins.mjs', import.meta.url).pathname;

const RUN_MCP = 'integrations/grok-build/scripts/run-mcp.sh';
const MCP_JSON = 'integrations/grok-bot/mcp.json';
const HERMES_README = 'integrations/hermes/README.md';
const NODE_MODULES_README = 'integrations/openclaw/node_modules/x/README.md';

/** Everything the fixtures pin, and the versions around them. */
const PUBLISHED = ['0.1.0', '0.74.0', '0.77.0', '1.2.3', '1.3.0-canary.2'];

let registry: FakeNpmRegistry;

beforeAll(async () => {
  registry = await startFakeNpmRegistry(PUBLISHED);
});

afterAll(async () => {
  await registry.close();
});

function run(args: string[], registryUrl = registry.url) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf-8',
    env: { ...process.env, npm_config_registry: registryUrl },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

const read = (root: string, path: string) => readFileSync(join(root, path), 'utf-8');

const FIXTURE_FILES: Record<string, string> = {
  [RUN_MCP]: '#!/usr/bin/env bash\nOVERDECK_CORE_VERSION="${OVERDECK_CORE_VERSION:-0.74.0}"\n',
  [MCP_JSON]: '{\n  "args": [\n    "@overdeck/core@0.77.0",\n  ]\n}\n',
  [HERMES_README]:
    'Run `npx -y @overdeck/core@<version> mcp connector serve`.\nCheck with `npm view @overdeck/core@<pin> version`.\n',
  [NODE_MODULES_README]: 'installs @overdeck/core@0.1.0\n',
};

function makeRoot(version = '1.2.3', files: Record<string, string> = FIXTURE_FILES): string {
  const root = mkdtempSync(join(tmpdir(), 'sync-core-pins-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }) + '\n');
  for (const [path, text] of Object.entries(files)) write(root, path, text);
  return root;
}

const grokBotMcpJson = (version: string) =>
  registrationLines('grok-bot', registrationFor({ version, env: {} })).slice(1).join('\n') + '\n';

describe('sync-core-pins.mjs (fixture root)', () => {
  it('sync rewrites every pin to the root version', () => {
    const root = makeRoot();

    const result = run(['--root', root]);

    expect(result.status).toBe(0);
    expect(read(root, RUN_MCP)).toContain('OVERDECK_CORE_VERSION:-1.2.3}');
    expect(read(root, MCP_JSON)).toContain('"@overdeck/core@1.2.3",');
    expect(result.stdout).toContain(`updated ${RUN_MCP}`);
    expect(result.stdout).toContain(`updated ${MCP_JSON}`);
    expect(result.stdout).toContain('core pins: 2 at 1.2.3, 2 file(s) updated');
  });

  it('sync leaves placeholders and node_modules untouched', () => {
    const root = makeRoot();
    const hermes = readFileSync(join(root, HERMES_README));
    const nodeModules = readFileSync(join(root, NODE_MODULES_README));

    expect(run(['--root', root]).status).toBe(0);

    expect(readFileSync(join(root, HERMES_README))).toEqual(hermes);
    expect(readFileSync(join(root, NODE_MODULES_README))).toEqual(nodeModules);
  });

  it('check fails and names the one hand-edited pin', () => {
    const root = makeRoot();
    run(['--root', root]);
    const edited = read(root, MCP_JSON).replace('1.2.3', '0.77.0');
    write(root, MCP_JSON, edited);
    const runMcp = read(root, RUN_MCP);

    const result = run(['--check', '--root', root]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`✗ ${MCP_JSON}:3 pins 0.77.0, but the other pins name 1.2.3`);
    expect(result.stderr).toContain('run: node integrations/shared/sync-core-pins.mjs');
    expect(result.stderr).not.toContain('run-mcp.sh');
    expect(read(root, MCP_JSON)).toBe(edited);
    expect(read(root, RUN_MCP)).toBe(runMcp);
  });

  it('check passes after sync', () => {
    const root = makeRoot();
    run(['--root', root]);

    const result = run(['--check', '--root', root]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('✓ 2 core pins match 1.2.3');
  });

  it('check fails when no pin exists', () => {
    const root = makeRoot('1.2.3', {});

    const result = run(['--check', '--root', root]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('✗ no core pins found under integrations/');
  });

  it('accepts a canary root version', () => {
    const root = makeRoot('1.3.0-canary.2');

    expect(run(['--root', root]).status).toBe(0);
    expect(read(root, MCP_JSON)).toContain('"@overdeck/core@1.3.0-canary.2",');

    const check = run(['--check', '--root', root]);
    expect(check.status).toBe(0);
    expect(check.stdout).toContain('✓ 2 core pins match 1.3.0-canary.2');
  });

  it('sync changes only the version digits', () => {
    const root = makeRoot('1.2.3', { [MCP_JSON]: grokBotMcpJson('0.77.0') });

    expect(run(['--root', root]).status).toBe(0);

    expect(read(root, MCP_JSON)).toBe(grokBotMcpJson('1.2.3'));
  });

  it('rejects a root version that is not a semver', () => {
    const root = makeRoot('latest');

    const result = run(['--root', root]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('✗ package.json version "latest" is not a semver');
    expect(read(root, MCP_JSON)).toBe(FIXTURE_FILES[MCP_JSON]);
  });

  // PAN-6235 D-4: Claude Code and Codex manifests follow the core version; other manifests keep theirs.
  const CLAUDE_MANIFEST = 'integrations/claude-code/.claude-plugin/plugin.json';
  const CODEX_MANIFEST = 'integrations/codex/plugin.json';
  // PAN-6238 D-4: the Antigravity CLI manifest follows the core version too.
  const ANTIGRAVITY_MANIFEST = 'integrations/antigravity/plugin.json';
  const OPENCLAW_PACKAGE = 'integrations/openclaw/package.json';
  const GROK_MANIFEST = 'integrations/grok-build/plugin.json';
  const manifest = (version: string) => `{\n  "name": "overdeck",\n  "version": "${version}"\n}\n`;
  const MANIFEST_FILES: Record<string, string> = {
    ...FIXTURE_FILES,
    [CLAUDE_MANIFEST]: manifest('0.1.0'),
    [CODEX_MANIFEST]: manifest('0.1.0'),
    [ANTIGRAVITY_MANIFEST]: manifest('0.1.0'),
    [OPENCLAW_PACKAGE]: manifest('0.1.0'),
    [GROK_MANIFEST]: manifest('0.1.0'),
  };

  it('sync stamps the Claude Code, Codex and Antigravity manifest versions', () => {
    const root = makeRoot('1.2.3', MANIFEST_FILES);

    const result = run(['--root', root]);

    expect(result.status).toBe(0);
    expect(read(root, CLAUDE_MANIFEST)).toBe(manifest('1.2.3'));
    expect(read(root, CODEX_MANIFEST)).toBe(manifest('1.2.3'));
    expect(read(root, ANTIGRAVITY_MANIFEST)).toBe(manifest('1.2.3'));
    expect(result.stdout).toContain('core pins: 5 at 1.2.3, 5 file(s) updated');
  });

  it('sync leaves other manifest versions untouched', () => {
    const root = makeRoot('1.2.3', MANIFEST_FILES);
    const openclaw = readFileSync(join(root, OPENCLAW_PACKAGE));
    const grok = readFileSync(join(root, GROK_MANIFEST));

    expect(run(['--root', root]).status).toBe(0);

    expect(readFileSync(join(root, OPENCLAW_PACKAGE))).toEqual(openclaw);
    expect(readFileSync(join(root, GROK_MANIFEST))).toEqual(grok);
  });

  it('check fails and names a stale Codex manifest version', () => {
    const root = makeRoot('1.2.3', MANIFEST_FILES);
    run(['--root', root]);
    write(root, CODEX_MANIFEST, manifest('0.1.0'));

    const result = run(['--check', '--root', root]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`✗ ${CODEX_MANIFEST}:3 pins 0.1.0, but the other pins name 1.2.3`);
    expect(result.stderr).not.toContain(CLAUDE_MANIFEST);
    expect(result.stderr).not.toContain(OPENCLAW_PACKAGE);
  });

  it('check fails and names a stale Antigravity manifest version', () => {
    const root = makeRoot('1.2.3', MANIFEST_FILES);
    run(['--root', root]);
    write(root, ANTIGRAVITY_MANIFEST, manifest('0.1.0'));

    const result = run(['--check', '--root', root]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`✗ ${ANTIGRAVITY_MANIFEST}:3 pins 0.1.0, but the other pins name 1.2.3`);
    expect(result.stderr).not.toContain(CODEX_MANIFEST);
  });

  it('rejects an unknown flag', () => {
    const result = run(['--bogus']);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('usage:');
  });
});

describe('a root version that npm does not have yet (PAN-8413)', () => {
  const CLAUDE_MANIFEST = 'integrations/claude-code/.claude-plugin/plugin.json';
  const manifest = (version: string) => `{\n  "name": "overdeck",\n  "version": "${version}"\n}\n`;
  const files = { ...FIXTURE_FILES, [CLAUDE_MANIFEST]: manifest('0.1.0') };

  it('writes the newest published version that is not newer, without canaries for a stable root', async () => {
    const listed = await startFakeNpmRegistry(['2.0.0', '1.2.2', '1.1.0', '1.2.3-canary.1']);
    const root = makeRoot('1.2.3', files);
    try {
      const result = run(['--root', root], listed.url);

      expect(result.status).toBe(0);
      expect(read(root, MCP_JSON)).toContain('"@overdeck/core@1.2.2",');
      expect(read(root, RUN_MCP)).toContain('OVERDECK_CORE_VERSION:-1.2.2}');
      expect(read(root, CLAUDE_MANIFEST)).toBe(manifest('1.2.2'));
      expect(result.stdout).toContain('core pins: 3 at 1.2.2, 3 file(s) updated (npm does not list 1.2.3 yet)');
      expect(run(['--check', '--root', root], listed.url).stdout).toContain('✓ 3 core pins match 1.2.2');
    } finally {
      await listed.close();
    }
  });

  it('writes nothing and exits 1 without an answer, and --check fails too', async () => {
    const down = await startFakeNpmRegistry([], 503);
    const root = makeRoot('1.2.3', files);
    try {
      const write = run(['--root', root], down.url);
      const check = run(['--check', '--root', root], down.url);

      expect(write.status).toBe(1);
      expect(write.stderr).toContain('✗ npm did not answer');
      expect(write.stderr).toContain('HTTP 503');
      expect(check.status).toBe(1);
      expect(read(root, MCP_JSON)).toBe(FIXTURE_FILES[MCP_JSON]);
      expect(read(root, CLAUDE_MANIFEST)).toBe(manifest('0.1.0'));
    } finally {
      await down.close();
    }
  }, 20_000);

  it('--check refuses a pin that npm does not list, and --offline leaves npm out', () => {
    const root = makeRoot('1.2.3', { [MCP_JSON]: grokBotMcpJson('1.2.1') });

    const checked = run(['--check', '--root', root]);
    const offline = run(['--check', '--offline', '--root', root], 'http://127.0.0.1:1/');

    expect(checked.status).toBe(1);
    expect(checked.stderr).toMatch(new RegExp(`✗ ${MCP_JSON}:\\d+ pins 1\\.2\\.1, which npm does not list`));
    expect(offline.status).toBe(0);
    expect(offline.stdout).toContain('✓ 1 core pins match 1.2.1 (npm not asked)');
  });

  it('--check refuses a pin newer than the root version', () => {
    const root = makeRoot('0.77.0', { [MCP_JSON]: grokBotMcpJson('1.2.3') });

    const result = run(['--check', '--root', root]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('pins 1.2.3, newer than package.json 0.77.0');
  });

  it('refuses --offline without --check', () => {
    expect(run(['--offline']).status).toBe(2);
  });
});

// PAN-5486 W-2 (FR-2, FR-6): the test shards fail on pins that differ. The release tag runs them before
// anything is published, so they compare no pin with the root version and do not ask npm (PAN-8413);
// the `integrations` CI job does.
describe('integrations/ in this repository', () => {
  it('every committed core pin names one version that is not newer than the root', () => {
    const result = run(['--check', '--offline']);

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^✓ \d+ core pins match \d+\.\d+\.\d+\S* \(npm not asked\)\n/);
  });
});
