import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { registrationFor } from '../../../src/lib/mcp/connector/connect-output.js';

// PAN-6238 WI-3 (FR-1, NFR-2): the Antigravity CLI plugin manifest, mcp_config.json, LICENSE,
// the shared copies, and a package-wide secret scan.
const pkg = (path: string) => new URL(`../../../integrations/antigravity/${path}`, import.meta.url);
const packageDir = fileURLToPath(pkg(''));
// PAN-5486 / PAN-6238 D-4: the release flow stamps the pin and the manifest version from the root version.
const ROOT_VERSION = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf-8')).version as string;

describe('integrations/antigravity manifest', () => {
  it('plugin.json carries the expected keys and follows the root version', () => {
    const plugin = JSON.parse(readFileSync(pkg('plugin.json'), 'utf-8'));

    expect(plugin.name).toBe('overdeck');
    expect(plugin.displayName).toBe('Overdeck');
    expect(plugin.license).toBe('MIT');
    expect(plugin.author?.name).toBe('Overdeck');
    expect(typeof plugin.description).toBe('string');
    expect(plugin.description.length).toBeGreaterThan(0);
    expect(plugin.description).toContain('Antigravity CLI');
    expect(plugin.version).toBe(ROOT_VERSION);
    expect(plugin).not.toHaveProperty('$schema');
    expect(plugin.logo).toBe('assets/logo.svg');
    expect(existsSync(pkg(plugin.logo))).toBe(true);
  });

  it('has no manifest directory or MCP file from another harness', () => {
    for (const dir of ['.antigravity-plugin', '.gemini-plugin', '.claude-plugin']) {
      expect(existsSync(pkg(dir))).toBe(false);
    }
    for (const file of ['.mcp.json', 'mcp.json']) {
      expect(existsSync(pkg(file))).toBe(false);
    }
  });

  it('mcp_config.json declares exactly the connector registration at the root version', () => {
    const mcp = JSON.parse(readFileSync(pkg('mcp_config.json'), 'utf-8'));

    expect(Object.keys(mcp.mcpServers)).toEqual(['overdeck']);
    expect(mcp.mcpServers.overdeck.command).toBe('npx');
    expect(mcp.mcpServers.overdeck.args).toEqual(registrationFor({ version: ROOT_VERSION, env: {} }).args);
  });

  it('LICENSE is a byte copy and the shared copies exist', () => {
    expect(readFileSync(pkg('LICENSE'))).toEqual(readFileSync(new URL('../../../integrations/LICENSE', import.meta.url)));
    expect(existsSync(pkg('skills/overdeck/SKILL.md'))).toBe(true);
    expect(existsSync(pkg('assets/logo.svg'))).toBe(true);
  });
});

describe('integrations/antigravity secrets', () => {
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
    expect(visited).toBeGreaterThanOrEqual(5);
  });
});
