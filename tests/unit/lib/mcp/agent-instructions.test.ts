/**
 * PAN-4927 W-INJ4 (PAN-4935): the tools block text is bounded, every tool
 * name it mentions is real, and the CLI block never leaks an MCP tool name.
 */
import { describe, expect, it } from 'vitest';

import {
  INSTRUCTION_TOOL_NAMES,
  OVERDECK_CLI_INSTRUCTIONS,
  OVERDECK_MCP_INSTRUCTIONS,
  overdeckInstructionsBlock,
} from '../../../../src/lib/mcp/agent-instructions.js';
import { HUMAN_CONTROL_MESSAGE } from '../../../../src/lib/browser/agent-sessions.js';
import { BrowserControlBusyError } from '../../../../src/lib/browser/tab-control.js';
import { ALL_TOOLS } from '../../../../src/lib/mcp/server.js';
import { SIGN_IN_TOOLS } from '../../../../src/lib/mcp/tools-sign-in.js';

const CLI_COMMANDS = [
  'pan worker run',
  'pan worker wait',
  'pan worker report',
  'pan task claim',
  'pan task done',
  'pan done',
  'pan handoff',
  'pan memory add',
  'pan memory search',
  'pan lane start',
  'pan lane wait',
  'pan conversations link-pr',
  'pan browser sign-in',
  'pan skills list',
  'pan skills add self --pack',
];

describe('agent-instructions (PAN-4935 W-1)', () => {
  it('each block is at most 1,500 characters', () => {
    expect(OVERDECK_MCP_INSTRUCTIONS.length).toBeLessThanOrEqual(1500);
    expect(OVERDECK_CLI_INSTRUCTIONS.length).toBeLessThanOrEqual(1500);
  });

  it('PAN-6304: says a missing tool is not available to the token, not out of role scope', () => {
    expect(OVERDECK_MCP_INSTRUCTIONS).toContain('A tool missing from your list is not available to your token.');
    expect(OVERDECK_MCP_INSTRUCTIONS).not.toContain("outside your role's scope");
  });

  it('every INSTRUCTION_TOOL_NAMES entry is a real ALL_TOOLS name and appears backticked in the MCP block', () => {
    const allToolNames = new Set(ALL_TOOLS.map((tool) => tool.name));
    for (const name of INSTRUCTION_TOOL_NAMES) {
      expect(allToolNames.has(name), name).toBe(true);
      expect(OVERDECK_MCP_INSTRUCTIONS, name).toContain(`\`${name}\``);
    }
  });

  it('no backticked underscore token in the MCP block is missing from INSTRUCTION_TOOL_NAMES', () => {
    const backtickedTokens = [...OVERDECK_MCP_INSTRUCTIONS.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    const underscoreTokens = backtickedTokens.filter((token) => /^[a-z]+(?:_[a-z]+)+$/.test(token));
    const allowed = new Set(INSTRUCTION_TOOL_NAMES);
    for (const token of underscoreTokens) expect(allowed.has(token), token).toBe(true);
  });

  it('the CLI block names every pan command and no backticked ALL_TOOLS name with an underscore', () => {
    for (const command of CLI_COMMANDS) expect(OVERDECK_CLI_INSTRUCTIONS, command).toContain(command);
    const backtickedTokens = [...OVERDECK_CLI_INSTRUCTIONS.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    const underscoreToolNames = new Set(ALL_TOOLS.map((tool) => tool.name).filter((name) => name.includes('_')));
    for (const token of backtickedTokens) expect(underscoreToolNames.has(token), token).toBe(false);
  });

  it('both blocks tell the agent to look for a named skill in the added packs (PAN-6211)', () => {
    for (const block of [OVERDECK_MCP_INSTRUCTIONS, OVERDECK_CLI_INSTRUCTIONS]) {
      expect(block).toContain('A skill the operator names that is not in your skill list');
    }
    expect(OVERDECK_MCP_INSTRUCTIONS).toContain(
      'call `list_skill_packs` with the name before you say it is unavailable; load it with `add_skills`',
    );
    expect(OVERDECK_CLI_INSTRUCTIONS).toContain('`pan skills list`');
    expect(OVERDECK_CLI_INSTRUCTIONS).toContain('`pan skills add self --pack <id>`');
    expect(INSTRUCTION_TOOL_NAMES).toEqual(expect.arrayContaining(['list_skill_packs', 'add_skills']));
  });

  it('both blocks, the browser refusals and the pan-browser skill lead to the sign-in request (PAN-7797)', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const skill = readFileSync(join(process.cwd(), 'sync-sources/skills/pan-browser/SKILL.md'), 'utf8');
    const texts: Array<[string, string]> = [
      [OVERDECK_MCP_INSTRUCTIONS, 'request_sign_in'],
      [OVERDECK_CLI_INSTRUCTIONS, 'pan browser sign-in'],
      [skill, 'pan browser sign-in'],
      [HUMAN_CONTROL_MESSAGE, 'request_sign_in'],
      [new BrowserControlBusyError({ tabId: 't' }).message, 'request_sign_in'],
      [SIGN_IN_TOOLS.map((tool) => tool.description).join(' '), 'request_sign_in'],
    ];
    for (const [text, way] of texts) {
      expect(text).toContain(way);
      expect(text).not.toMatch(/take control\b(?! of it)|\bpress Web\b|\bclick Web\b|\*\*Web\*\*/i);
    }
  });

  it('both blocks and the skill give a public address, never a localhost link (PAN-7838)', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    expect(OVERDECK_MCP_INSTRUCTIONS).toContain('give its public `url` to `request_sign_in`/`request_secret`; never a localhost link');
    expect(OVERDECK_CLI_INSTRUCTIONS).toContain('`pan browser sign-in --site <name> --reason <why> --url <public address>`');

    const skill = readFileSync(join(process.cwd(), 'sync-sources/skills/pan-browser/SKILL.md'), 'utf8');
    const section = skill.split('## When a page needs a sign-in (agents)')[1]!.split('\n## ')[0]!;
    // The order, then the three cases for Overdeck's browser, then keys and values that are no secret.
    const inOrder = [
      'A helper in their Chrome', 'A sign-in', 'A new helper',
      '`request_secret` with the `url`', '`ask_operator` and give the page as its `link`',
      "`browser: 'overdeck'` with `why`", 'for hours', 'Nobody uses Chrome', 'helper was refused',
    ].map((text) => section.indexOf(text));
    expect(inOrder).not.toContain(-1);
    expect(inOrder).toEqual([...inOrder].sort((a, b) => a - b));
    expect(section).toContain('Never give a person a localhost link');
  });

  it('overdeckInstructionsBlock picks the block by the overdeckMcp flag', () => {
    expect(overdeckInstructionsBlock(true)).toBe(OVERDECK_MCP_INSTRUCTIONS);
    expect(overdeckInstructionsBlock(false)).toBe(OVERDECK_CLI_INSTRUCTIONS);
  });
});
