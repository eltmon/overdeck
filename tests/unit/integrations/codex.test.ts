import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { registrationFor } from '../../../src/lib/mcp/connector/connect-output.js';

// PAN-6235 WI-5 (FR-2, FR-5, FR-7): the Codex plugin in the Agent Plugins format: plugin.json,
// mcp.json, LICENSE, README, the shared copies, and a package-wide secret scan.
const pkg = (path: string) => new URL(`../../../integrations/codex/${path}`, import.meta.url);
const packageDir = fileURLToPath(pkg(''));
// PAN-5486 / PAN-6235 D-4: the release flow stamps the pin and the manifest version from the root version.
const ROOT_VERSION = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf-8')).version as string;

describe('integrations/codex manifest', () => {
  it('plugin.json is an Agent Plugins manifest that follows the root version', () => {
    const plugin = JSON.parse(readFileSync(pkg('plugin.json'), 'utf-8'));

    expect(plugin.$schema).toBe('https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
    expect(plugin.name).toBe('overdeck');
    expect(plugin.version).toBe(ROOT_VERSION);
    const ui = plugin.extensions['com.openai'].interface;
    expect(ui.displayName).toBe('Overdeck');
    expect(existsSync(pkg(ui.logo))).toBe(true);
  });

  it('has no .codex-plugin/ fallback directory', () => {
    expect(existsSync(pkg('.codex-plugin'))).toBe(false);
  });

  it('mcp.json declares exactly the stdio connector registration at the root version', () => {
    const mcp = JSON.parse(readFileSync(pkg('mcp.json'), 'utf-8'));

    expect(Object.keys(mcp.mcpServers)).toEqual(['overdeck']);
    const server = mcp.mcpServers.overdeck;
    expect(server.type).toBe('stdio');
    expect(server.command).toBe('npx');
    expect(server.args).toEqual(registrationFor({ version: ROOT_VERSION, env: {} }).args);
  });

  it('LICENSE is a byte copy and the shared copies exist', () => {
    expect(readFileSync(pkg('LICENSE'))).toEqual(readFileSync(new URL('../../../integrations/LICENSE', import.meta.url)));
    expect(existsSync(pkg('skills/overdeck/SKILL.md'))).toBe(true);
    expect(existsSync(pkg('assets/logo.svg'))).toBe(true);
  });
});

describe('integrations/codex README', () => {
  it('gives both install commands and the pinned connect command', () => {
    const readme = readFileSync(pkg('README.md'), 'utf-8');

    expect(readme).toContain('codex plugin marketplace add eltmon/overdeck');
    expect(readme).toContain('codex plugin add overdeck@overdeck');
    expect(readme).toContain(`npx -y @overdeck/core@${ROOT_VERSION} mcp connector connect --name "Codex"`);
  });
});

describe('integrations/codex secrets', () => {
  it('no file contains a token-shaped string', () => {
    const TOKEN_PATTERN = /\bod[klr]_[0-9a-f]{16,}/;
    let visited = 0;

    function walk(dir: string) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const entryPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(entryPath);
          continue;
        }
        visited += 1;
        const content = readFileSync(entryPath, 'utf-8');
        expect(content).not.toMatch(TOKEN_PATTERN);
      }
    }

    walk(packageDir);
    expect(visited).toBeGreaterThanOrEqual(8);
  });
});
