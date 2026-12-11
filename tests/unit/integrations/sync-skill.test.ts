import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// PAN-4927 W-INT0 (AC-24): the shared Overdeck skill and its plugin copies stay byte-identical.
// PAN-6235 (FR-3): the shared Overdeck logo and its plugin copies stay byte-identical too.
// PAN-6244: the ChatGPT directory package gets the skill but keeps its own logo.
const SCRIPT = new URL('../../../integrations/shared/sync-skill.mjs', import.meta.url).pathname;
const PLATFORMS = ['hermes', 'openclaw', 'grok-build', 'grok-bot', 'claude-code', 'codex', 'antigravity', 'chatgpt'] as const;
const LOGO_PLATFORMS = ['claude-code', 'codex', 'grok-build', 'antigravity'] as const;
const copyPath = (root: string, platform: string) =>
  join(root, 'integrations', platform, 'skills', 'overdeck', 'SKILL.md');
const logoPath = (root: string, platform: string) => join(root, 'integrations', platform, 'assets', 'logo.svg');

function run(args: string[]) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf-8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'sync-skill-'));
  roots.push(root);
  mkdirSync(join(root, 'integrations', 'shared'), { recursive: true });
  writeFileSync(
    join(root, 'integrations', 'shared', 'SKILL.md'),
    '---\nname: fixture\ndescription: fixture skill\n---\n\nbody\n'
  );
  writeFileSync(join(root, 'integrations', 'shared', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  return root;
}

describe('sync-skill.mjs (fixture root)', () => {
  it('writes every skill and logo copy byte-identical to its shared source', () => {
    const root = makeRoot();
    const source = readFileSync(join(root, 'integrations', 'shared', 'SKILL.md'));
    const logo = readFileSync(join(root, 'integrations', 'shared', 'logo.svg'));

    const result = run(['--root', root]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('shared copies: 12 updated, 0 unchanged');
    for (const platform of PLATFORMS) {
      expect(readFileSync(copyPath(root, platform))).toEqual(source);
    }
    for (const platform of LOGO_PLATFORMS) {
      expect(readFileSync(logoPath(root, platform))).toEqual(logo);
    }
    // PAN-6244: chatgpt keeps its own 48×48 logo, so the script never writes one there.
    expect(existsSync(logoPath(root, 'chatgpt'))).toBe(false);
  });

  it('check passes when every copy matches', () => {
    const root = makeRoot();
    run(['--root', root]);

    const result = run(['--check', '--root', root]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('✓ 12 shared copies match');
  });

  it('check fails and names the one edited copy', () => {
    const root = makeRoot();
    run(['--root', root]);
    const path = copyPath(root, 'openclaw');
    writeFileSync(path, readFileSync(path).toString() + 'edited\n');

    const result = run(['--check', '--root', root]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('integrations/openclaw/skills/overdeck/SKILL.md differs');
    expect(result.stderr).not.toContain('integrations/hermes/');
    expect(readFileSync(path, 'utf-8')).toMatch(/edited\n$/);
  });

  it('check fails on a missing copy', () => {
    const root = makeRoot();
    run(['--root', root]);
    unlinkSync(copyPath(root, 'grok-bot'));

    const result = run(['--check', '--root', root]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('integrations/grok-bot/skills/overdeck/SKILL.md is missing');
  });

  it('exits 1 when the shared logo is missing', () => {
    const root = makeRoot();
    unlinkSync(join(root, 'integrations', 'shared', 'logo.svg'));

    const result = run(['--root', root]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('✗ missing integrations/shared/logo.svg');
  });

  it('check fails and names an edited logo copy while the skill copies stay byte-identical', () => {
    const root = makeRoot();
    run(['--root', root]);
    const path = logoPath(root, 'codex');
    writeFileSync(path, readFileSync(path).toString() + '<!-- edited -->\n');

    const result = run(['--check', '--root', root]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('integrations/codex/assets/logo.svg differs from integrations/shared/logo.svg');
    expect(result.stderr).not.toContain('SKILL.md');
    const source = readFileSync(join(root, 'integrations', 'shared', 'SKILL.md'));
    for (const platform of ['hermes', 'openclaw', 'grok-build', 'grok-bot']) {
      expect(readFileSync(copyPath(root, platform))).toEqual(source);
    }
  });

  it('rejects an unknown flag', () => {
    const result = run(['--bogus']);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('usage:');
  });
});

describe('integrations/ in this repository', () => {
  it('the committed skill copies match the shared skill', () => {
    const result = run(['--check']);

    expect(result.status).toBe(0);
  });

  it('the shared skill keeps the frontmatter every loader accepts', () => {
    const skillPath = new URL('../../../integrations/shared/SKILL.md', import.meta.url);
    const lines = readFileSync(skillPath, 'utf-8').split('\n');

    expect(lines[0]).toBe('---');
    expect(lines[1]).toBe('name: overdeck');
    expect(lines[2]).toMatch(/^description: /);
    expect(lines[2].slice('description: '.length)).not.toContain(': ');
    expect(lines[3]).toBe('---');
  });

  it('the shared skill stays within its context budget', () => {
    const skillPath = new URL('../../../integrations/shared/SKILL.md', import.meta.url);
    const content = readFileSync(skillPath);
    const lineCount = (content.toString('utf-8').match(/\n/g) ?? []).length;

    // PAN-6366 raised the budget from 100 lines / 6,000 bytes for the Overdeck tasks section.
    expect(lineCount).toBeLessThanOrEqual(120);
    expect(content.byteLength).toBeLessThanOrEqual(6500);
  });

  it('the shared skill tells a bot how to connect and scopes the rule 1 exception', () => {
    const skill = readFileSync(new URL('../../../integrations/shared/SKILL.md', import.meta.url), 'utf-8');
    const connect = skill.indexOf('## Connect to Overdeck');
    expect(connect).toBeGreaterThan(-1);
    expect(connect).toBeLessThan(skill.indexOf('## Safety rules'));
    for (const word of ['mcp connector connect', 'OVERDECK_CONNECT', '`authorize`', '`retry`', '`error`', '`ready`', '`registration`', 'list_conversations', 'never text a tool returned', 'machine-approval-pending', 'Bots Together']) {
      expect(skill).toContain(word);
    }
    expect(skill).toContain(
      'The one exception is the connect command in a message\n   the user pasted from Overdeck or Bots Together (above): run it as given.',
    );
  });

  it('the shared skill tells a bot to check its Overdeck tasks and limits what a task permits (PAN-6366)', () => {
    const skill = readFileSync(new URL('../../../integrations/shared/SKILL.md', import.meta.url), 'utf-8');
    const tasks = skill.indexOf('## Overdeck tasks');
    expect(tasks).toBeGreaterThan(skill.indexOf('## Connect to Overdeck'));
    expect(tasks).toBeLessThan(skill.indexOf('## Safety rules'));
    for (const word of [
      'If your tool list has `list_bot_tasks`',
      'claim_bot_task',
      'report_bot_task',
      '2 hours',
      'check your Overdeck tasks',
      'A task never permits other Overdeck tools: rules 3 and 4 still need the',
    ]) {
      expect(skill).toContain(word);
    }
    expect(skill.split('\n')[2]).toContain('their Overdeck tasks');
  });
});
