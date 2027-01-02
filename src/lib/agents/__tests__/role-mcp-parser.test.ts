import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCodexLauncherFields, getRoleRuntimeBaseCommand, parseRoleMcpServers, roleSystemPromptInjection } from '../runtime-command.js';

const ROLE = `---
name: test
tools:
  - Read
  - Bash
mcpServers:
  - playwright:
      type: stdio
      command: npx
      args:
        - "-y"
        - "@playwright/mcp@0.0.78"
---
Test role body.
`;

describe('parseRoleMcpServers', () => {
  let tempDir: string;
  let previousOverdeckHome: string | undefined;
  let previousHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'role-mcp-parser-'));
    previousOverdeckHome = process.env.OVERDECK_HOME;
    previousHome = process.env.HOME;
    process.env.OVERDECK_HOME = tempDir;
    process.env.HOME = tempDir;
  });

  afterEach(() => {
    if (previousOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = previousOverdeckHome;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('flattens the test role Playwright server definition', () => {
    const rolePath = join(tempDir, 'test.md');
    writeFileSync(rolePath, ROLE);

    expect(parseRoleMcpServers(rolePath)).toEqual({
      playwright: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@playwright/mcp@0.0.78'],
      },
    });
  });

  it('returns an empty record for missing, absent, or malformed frontmatter', () => {
    const absentPath = join(tempDir, 'absent.md');
    const malformedPath = join(tempDir, 'malformed.md');
    writeFileSync(absentPath, 'No frontmatter here.');
    writeFileSync(malformedPath, '---\nmcpServers: [\n---\nBody');

    expect(parseRoleMcpServers(join(tempDir, 'missing.md'))).toEqual({});
    expect(parseRoleMcpServers(absentPath)).toEqual({});
    expect(parseRoleMcpServers(malformedPath)).toEqual({});
  });

  it('preserves Claude role MCP config and allowed-tools flags', () => {
    const rolePath = join(tempDir, 'test.md');
    writeFileSync(rolePath, ROLE);

    const flags = roleSystemPromptInjection(rolePath);
    const mcpPath = join(tempDir, 'role-prompts', 'test.mcp.json');

    expect(flags).toContain(` --mcp-config '${mcpPath}'`);
    expect(flags).toContain(" --allowedTools 'Read,Bash,mcp__playwright,mcp__overdeck'");
    expect(JSON.parse(readFileSync(mcpPath, 'utf8'))).toEqual({
      mcpServers: parseRoleMcpServers(rolePath),
    });
  });

  it('emits no allow-list for a role without tools: (PAN-4932 D-8)', () => {
    const rolePath = join(tempDir, 'plain.md');
    writeFileSync(rolePath, '---\neffort: high\n---\nBody');

    expect(roleSystemPromptInjection(rolePath)).not.toContain('--allowedTools');
  });

  it('preserves role MCP servers across Codex home rewrites', async () => {
    const fields = await getCodexLauncherFields('agent-test-mcp', 'gpt-5.6', tempDir, 'test');
    await getCodexLauncherFields('agent-test-mcp', 'gpt-5.6', tempDir, 'test');

    const config = readFileSync(join(fields.codexHome, 'config.toml'), 'utf8');
    expect(config).toContain('[mcp_servers.playwright]');
    expect(config).toContain('command = "npx"');
    expect(config).toContain('args = ["-y", "@playwright/mcp@0.0.78"]');
  });

  it('merges a passed overdeck server map after the role servers (PAN-4933)', async () => {
    const fields = await getCodexLauncherFields('agent-test-mcp-overdeck', 'gpt-5.6', tempDir, 'test', undefined, {
      overdeck: { type: 'stdio', command: 'overdeck', args: ['mcp', 'serve'], defaultToolsApprovalMode: 'approve' },
    });

    const config = readFileSync(join(fields.codexHome, 'config.toml'), 'utf8');
    expect(config).toContain('[mcp_servers.playwright]');
    expect(config).toContain('[mcp_servers.overdeck]');
    expect(config).toContain('default_tools_approval_mode = "approve"');
  });

  it('writes no MCP section for a role without declared servers', async () => {
    const fields = await getCodexLauncherFields('agent-work-no-mcp', 'gpt-5.6', tempDir, 'work');
    const config = readFileSync(join(fields.codexHome, 'config.toml'), 'utf8');

    expect(config).not.toContain('[mcp_servers');
  });

  it('warns when ohmypi cannot provision a role MCP server', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const command = await getRoleRuntimeBaseCommand('gpt-5.6', 'agent-test', 'test', 'ohmypi');

    expect(command).toBe("omp --mode rpc --model 'gpt-5.6'");
    expect(warn).toHaveBeenCalledWith(
      "[spawn] role 'test' declares MCP servers (playwright) but harness 'ohmypi' does not provision MCP — those tools will be unavailable",
    );
    warn.mockRestore();
  });

  it('does not warn for roles without MCP or harnesses that provision it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await getRoleRuntimeBaseCommand('gpt-5.6', 'agent-work', 'work', 'ohmypi');
    await getRoleRuntimeBaseCommand('gpt-5.6', 'agent-test', 'test', 'codex');

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
