/** PAN-7837 WI-4: the CLI for skills from npm packages, against a real project in a temp home. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-packages-home-'));
  process.env.OVERDECK_HOME = dir;
  return { home: dir };
});
class Exit extends Error {}
vi.mock('../../exit.js', () => ({ exitCli: (code: number) => { throw new Exit(String(code)); } }));

import { getPack } from '../../../lib/skill-packs/sources.js';
import { registerSkillsCommands } from '../skills.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'skills-packages-')));
let out: string[];

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

async function run(...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerSkillsCommands(program);
  await program.parseAsync(['skills', ...args], { from: 'user' });
}

beforeEach(() => {
  out = [];
  vi.stubEnv('OVERDECK_AGENT_ID', '');
  vi.stubEnv('OVERDECK_CONVERSATION', '');
  vi.spyOn(console, 'log').mockImplementation((line = '') => void out.push(String(line)));
  vi.spyOn(console, 'error').mockImplementation((line = '') => void out.push(String(line)));
  rmSync(join(home, 'config.yaml'), { force: true });
  write(join(home, 'projects.yaml'), `projects:\n  demo:\n    name: Demo\n    path: ${root}\n`);
  write(join(root, 'package.json'), JSON.stringify({ dependencies: { '@tanstack/thing': '*', '@tanstack/react-query': '*' } }));
  const thing = join(root, 'node_modules/@tanstack/thing');
  write(join(thing, 'package.json'), '{"name":"@tanstack/thing","version":"1.2.3","license":"MIT","dependencies":{"core":"*"}}');
  write(join(thing, 'skills/state/SKILL.md'), '---\nname: state\ndescription: State\n---\nText.\n');
  write(join(root, 'node_modules/@tanstack/react-query/package.json'), '{"name":"@tanstack/react-query","version":"5.0.0"}');
  write(join(root, 'node_modules/core/package.json'), '{"name":"core","version":"9.0.0"}');
  write(join(root, 'node_modules/core/skills/core/SKILL.md'), 'Core.');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe('pan skills packages', () => {
  it('prints packages, packages brought along and refused ones as JSON', async () => {
    await run('packages', '--project', 'demo', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({
      project: 'demo',
      packages: [{ name: '@tanstack/thing', version: '1.2.3', license: 'MIT', skills: ['thing-state'] }],
      broughtAlong: [{ name: 'core', version: '9.0.0', license: null }],
      refused: [],
    });
  });

  it('names the option when the current directory is in no project', async () => {
    await expect(run('packages')).rejects.toThrow('1');
    expect(out.join('\n')).toContain('--project <key>');
  });
});

describe('pan skills pack add and update for npm packages', () => {
  it('shows the packages, says that Query ships none, and stores the confirmation', async () => {
    await run('pack', 'add', 'tanstack', '--project', 'demo', '--yes');
    const text = out.join('\n');
    expect(text).toContain('@tanstack/thing 1.2.3 (MIT): thing-state');
    expect(text).toContain('@tanstack/react-query 5.0.0 (ships no skills)');
    expect(text).toContain('core 9.0.0 (has skills; your project does not name it)');
    expect(text).toContain('Confirmed tanstack for demo.');
    expect((await getPack('tanstack'))?.projects?.['demo']).toHaveLength(1);
    await run('pack', 'update', 'tanstack', '--project', 'demo', '--yes');
    expect(out.at(-1)).toBe('tanstack is up to date for demo.');
  });

  it('adds one package by name under its own id', async () => {
    await run('pack', 'add', 'npm:@tanstack/thing', '--project', 'demo', '--yes');
    expect(await getPack('npm-tanstack-thing')).toMatchObject({ url: 'npm:@tanstack/thing', adapter: 'npm-packages' });
  });

  it('says which options a pack does not use', async () => {
    await run('pack', 'add', 'tanstack', '--project', 'demo', '--ref', 'main', '--yes');
    expect(out).toContain('--ref is not used: tanstack comes from installed npm packages.');
    out = [];
    await expect(run('pack', 'update', 'vite', '--project', 'demo')).rejects.toThrow();
    expect(out).toContain('--project is not used: vite comes from git and is the same for every project.');
  });

  it('writes nothing without a confirmation', async () => {
    await expect(run('pack', 'add', 'tanstack', '--project', 'demo')).rejects.toThrow('1');
    expect(await getPack('tanstack')).toBeNull();
  });

  it.each(['OVERDECK_AGENT_ID', 'OVERDECK_CONVERSATION'])('refuses an agent (%s), also with --yes', async (name) => {
    vi.stubEnv(name, 'agent-pan-1');
    for (const verb of ['add', 'update']) await expect(run('pack', verb, 'tanstack', '--project', 'demo', '--yes')).rejects.toThrow('1');
    expect(out.join('\n')).toContain('Skills in the settings of the project');
    expect(await getPack('tanstack')).toBeNull();
  });
});
