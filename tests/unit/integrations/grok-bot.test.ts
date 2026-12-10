import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { connectMessage } from '../../../src/dashboard/frontend/src/components/Settings/anywhere/connectMessage';
import {
  BOT_TASKS_INSTRUCTIONS,
  BOT_TASKS_LEVEL_NOTE,
  botTaskSchedule,
  defaultBotName,
  oauthIssueCommand,
  xaiExample,
  PUBLIC_MCP_PLACEHOLDER_URL,
} from '../../../src/dashboard/frontend/src/components/Settings/anywhere/botSnippets';
import { registrationFor, registrationLines } from '../../../src/lib/mcp/connector/connect-output.js';

// PAN-4956 W-INT4 WI-2 (AC-2), WI-5 (AC-5): the Grok Bot plugin manifest, mcp.json, LICENSE,
// README, and a package-wide secret scan.
// PAN-6237's manifest shape. PAN-6236 removed `grokBotMcpJson` from the dashboard's botSnippets, so the
// manifest tests keep their own copy of the expected JSON.
const grokBotMcpJson = ({ url }: { url: string }) => JSON.stringify({ mcpServers: { overdeck: { url } } }, null, 2);

const pluginJsonPath = new URL('../../../integrations/grok-bot/.cursor-plugin/plugin.json', import.meta.url);
const mcpJsonPath = new URL('../../../integrations/grok-bot/mcp.json', import.meta.url);
const licensePath = new URL('../../../integrations/grok-bot/LICENSE', import.meta.url);
const labelMcpJsonPath = new URL('../../../integrations/grok-bot/variants/label/mcp.json', import.meta.url);
const labelVariablesPath = new URL('../../../integrations/grok-bot/variants/label/variables.json', import.meta.url);
const skillPath = new URL('../../../integrations/grok-bot/skills/overdeck/SKILL.md', import.meta.url);
const rootLicensePath = new URL('../../../integrations/LICENSE', import.meta.url);
const readmePath = new URL('../../../integrations/grok-bot/README.md', import.meta.url);
// The committed mcp.json text: one overdeck server at `url`, two-space JSON, trailing newline.
const mcpJsonText = (url: string): string => `${JSON.stringify({ mcpServers: { overdeck: { url } } }, null, 2)}\n`;
const grokBotDir = fileURLToPath(new URL('../../../integrations/grok-bot/', import.meta.url));
// PAN-5486: the release flow stamps the pin from the root package.json version.
const ROOT_VERSION = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf-8')).version as string;

describe('integrations/grok-bot manifest', () => {
  it('plugin.json carries the expected keys', () => {
    const plugin = JSON.parse(readFileSync(pluginJsonPath, 'utf-8'));

    expect(plugin.name).toBe('overdeck');
    expect(plugin.displayName).toBe('Overdeck');
    expect(plugin.version).toBe('0.1.0');
    expect(plugin.license).toBe('MIT');
    expect(plugin.skills).toBe('./skills/');
    expect(plugin.mcpServers).toBe('./mcp.json');
    expect(typeof plugin.description).toBe('string');
    expect(plugin.description.length).toBeGreaterThan(0);
  });

  // PAN-6235 WI-7 (FR-3): plugin.json names the logo. PAN-6237 keeps Grok Bot's own plated copy.
  it('plugin.json names the Overdeck logo and the file exists', () => {
    const plugin = JSON.parse(readFileSync(pluginJsonPath, 'utf-8'));

    expect(plugin.logo).toBe('assets/logo.svg');
    expect(existsSync(new URL(`../../../integrations/grok-bot/${plugin.logo}`, import.meta.url))).toBe(true);
  });

  it('the shared skill copy exists', () => {
    expect(existsSync(skillPath)).toBe(true);
  });

  it('mcp.json points at the public MCP URL through the OVERDECK_MCP_URL variable (PAN-6237)', () => {
    const text = readFileSync(mcpJsonPath, 'utf-8');
    expect(text).toBe(mcpJsonText('${OVERDECK_MCP_URL}'));
  });

  it('plugin.json declares OVERDECK_MCP_URL as a required string variable (PAN-6237)', () => {
    const plugin = JSON.parse(readFileSync(pluginJsonPath, 'utf-8'));
    expect(plugin.variables).toMatchObject({
      type: 'object',
      required: ['OVERDECK_MCP_URL'],
      properties: { OVERDECK_MCP_URL: { type: 'string' } },
    });
  });

  it('every ${NAME} placeholder in mcp.json names a declared plugin variable', () => {
    const plugin = JSON.parse(readFileSync(pluginJsonPath, 'utf-8'));
    const names = [...readFileSync(mcpJsonPath, 'utf-8').matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(Object.keys(plugin.variables.properties), name).toContain(name);
  });

  it('plugin.json names a square logo on a background plate (PAN-6237)', () => {
    const plugin = JSON.parse(readFileSync(pluginJsonPath, 'utf-8'));
    expect(plugin.logo).toBe('assets/logo.svg');
    const logoPath = new URL(`../../../integrations/grok-bot/${plugin.logo}`, import.meta.url);
    expect(existsSync(logoPath)).toBe(true);
    const svg = readFileSync(logoPath, 'utf-8');
    const viewBox = svg.match(/<svg[^>]*\sviewBox="0 0 (\d+) (\d+)"/);
    expect(viewBox?.[1]).toBeDefined();
    expect(viewBox?.[1]).toBe(viewBox?.[2]);
    const plate = svg.match(/<rect[^>]*\swidth="(\d+)"/);
    expect(plate?.[1]).toBe(viewBox?.[1]);
  });

  it('the label variant mcp.json builds the relay URL from OVERDECK_LABEL (PAN-6237)', () => {
    const text = readFileSync(labelMcpJsonPath, 'utf-8');
    expect(text).toBe(mcpJsonText('https://${OVERDECK_LABEL}.mcp.overdeck.ai/mcp'));
  });

  it('every ${NAME} placeholder in the label variant names a variable in variables.json', () => {
    const variables = JSON.parse(readFileSync(labelVariablesPath, 'utf-8'));
    expect(variables).toMatchObject({ type: 'object', required: ['OVERDECK_LABEL'], properties: { OVERDECK_LABEL: { type: 'string' } } });
    const names = [...readFileSync(labelMcpJsonPath, 'utf-8').matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(Object.keys(variables.properties), name).toContain(name);
  });

  it('LICENSE is a byte copy of integrations/LICENSE', () => {
    expect(readFileSync(licensePath)).toEqual(readFileSync(rootLicensePath));
  });
});

describe('integrations/grok-bot README', () => {
  it('contains the dialog snippets verbatim, the Public MCP mcp.json, and names both examples', () => {
    const readme = readFileSync(readmePath, 'utf-8');

    // PAN-6236: the dialog now shows Grok Bot's in-app steps instead of this file; the README's
    // plugin-package route still replaces mcp.json with the public URL.
    expect(readme).toContain(JSON.stringify({ mcpServers: { overdeck: { url: PUBLIC_MCP_PLACEHOLDER_URL } } }, null, 2));
    expect(readme).toContain(xaiExample({ url: PUBLIC_MCP_PLACEHOLDER_URL }));
    expect(readme).toContain(oauthIssueCommand({ name: 'xai-api', level: 'read' }));
    expect(readme).toContain('examples/xai-api.ts');
    expect(readme).toContain('examples/xai-api.py');
  });

  it('leads with Public MCP and keeps the connector flow under its own heading (PAN-5486)', () => {
    const readme = readFileSync(readmePath, 'utf-8');

    expect(readme.match(/^## .*/m)?.[0]).toBe('## Before you start');
    const publicMcp = readme.indexOf('## Grok Bot over Public MCP');
    expect(publicMcp).toBeGreaterThan(-1);
    expect(publicMcp).toBeLessThan(readme.indexOf("## The connector route (fails from Grok Bot's sandbox)"));
    expect(readme).toContain('https://github.com/eltmon/overdeck/issues/5242');
    expect(readme).toContain(
      connectMessage({ platform: 'grok-bot', botName: defaultBotName('grok-bot'), machineLabel: '<machine>', version: '<version>', pairingString: '<pairing string>' }),
    );
    expect(readme).toContain(readFileSync(mcpJsonPath, 'utf-8').trimEnd());
    expect(readme).toContain(registrationLines('grok-bot', registrationFor({ version: ROOT_VERSION, env: {} })).slice(1).join('\n'));
  });

  it('gives the Overdeck tasks setup between Public MCP and the xAI API (PAN-6366)', () => {
    const readme = readFileSync(readmePath, 'utf-8');

    const tasks = readme.indexOf('## Overdeck tasks');
    expect(tasks).toBeGreaterThan(readme.indexOf('## Grok Bot over Public MCP'));
    expect(tasks).toBeLessThan(readme.indexOf('## xAI API'));
    expect(readme).toContain(BOT_TASKS_INSTRUCTIONS);
    expect(readme).toContain(BOT_TASKS_LEVEL_NOTE);
    expect(readme).toContain('docs/bot-tasks-checkpoint.md');
    expect(readme).toContain('Read only, or Can message if Grok Bot should do Overdeck tasks');
    expect(readme).not.toContain('Read only unless you want more');
    const schedule = botTaskSchedule('grok-bot');
    if (schedule !== null) expect(readme).toContain(schedule.prompt);
    else expect(readme).toContain('not been verified live');
  });
});

describe('integrations/grok-bot secrets', () => {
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

    walk(grokBotDir);
    expect(visited).toBeGreaterThanOrEqual(7);
  });
});
