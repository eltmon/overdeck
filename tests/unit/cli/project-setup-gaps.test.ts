/** PAN-8059: the command line says what a new project still needs, and writes the gates on request. Real git, real registry. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import { makeRepo } from '../../helpers/stays-local-repo.js';

const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8059-gaps-${process.pid}`;
  process.env.HOME = dir;
  process.env.OVERDECK_HOME = `${dir}/.overdeck`;
  return dir;
});
vi.mock('../../../src/lib/workspaces/create.js', () => ({ resolveWorkspaceCreateIntent: vi.fn(async () => ({ findings: [], warnings: [] })), performWorkspaceCreate: vi.fn(async () => ({ id: 'main' })) }));
vi.mock('../../../src/lib/workspaces/resolver.js', async (importOriginal) => ({ ...(await importOriginal<object>()), getMainWorkspace: () => null }));

const { projectAddCommand, projectFinishSetupCommand } = await import('../../../src/cli/commands/project.js');

const REGISTRY = join(home, '.overdeck', 'projects.yaml');
const registry = () => readFileSync(REGISTRY, 'utf8');
const gatesOf = (key: string) => (parse(registry()) as { projects: Record<string, { quality_gates?: unknown }> }).projects[key]?.quality_gates;
const NO_TRACKER = 'This project names no issue tracker';

let lines: string[];
const printed = () => lines.join('\n');

function repo(name: string, scripts: Record<string, string>): string {
  const dir = join(home, name);
  makeRepo(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts }));
  return dir;
}

beforeAll(() => mkdirSync(join(home, '.overdeck'), { recursive: true }));
beforeEach(() => {
  lines = [];
  for (const method of ['error', 'log'] as const) {
    // eslint-disable-next-line no-control-regex
    vi.spyOn(console, method).mockImplementation((line: unknown) => { lines.push(String(line ?? '').replace(/\u001b\[\d+m/g, '')); });
  }
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('pan project add', () => {
  it('prints what is missing first in the next steps', async () => {
    await projectAddCommand(repo('alpha', { test: 'vitest run' }), {});

    const order = [
      'Next Steps:',
      `${NO_TRACKER}, so Overdeck looks for its ALPHA issues in Linear.`,
      'package.json has no typecheck or lint script',
      '    quality_gates:\n      test:\n        command: npm run test',
      'pan project finish-setup alpha --script-gates',
      'Configure workspace settings',
      'Create workspace templates',
    ].map((text) => printed().indexOf(text));
    expect(order, printed()).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(gatesOf('alpha')).toBeUndefined();
  });

  it.each([
    ['--linear-team', 'beta', { linearTeam: 'BETA' }],
    ['--rally-project', 'gamma', { rallyProject: '/project/1' }],
  ])('prints no missing tracker with %s', async (_flag, name, options) => {
    await projectAddCommand(repo(name, { test: 'vitest run' }), options);
    expect(printed()).not.toContain(NO_TRACKER);
    expect(printed()).toContain(`pan project finish-setup ${name} --script-gates`);
  });
});

describe('pan project finish-setup --script-gates', () => {
  it('writes the gates that fit, and then changes nothing', async () => {
    const dir = repo('delta', { lint: 'eslint .', test: 'vitest run' });
    await projectAddCommand(dir, {});
    lines = [];

    await projectFinishSetupCommand('delta', { scriptGates: true });
    expect(gatesOf('delta')).toEqual({ lint: { command: 'npm run lint' }, test: { command: 'npm run test' } });
    expect(printed()).toContain('✓ Wrote quality_gates of delta to projects.yaml.');
    expect(printed()).not.toContain('--script-gates');

    const written = registry();
    lines = [];
    await projectFinishSetupCommand('delta', { scriptGates: true });
    expect(registry()).toBe(written);
    expect(printed()).toContain('delta already sets quality_gates; nothing was changed.');
  });

  it('says what to do when no script fits, and offers nothing without the option', async () => {
    await projectAddCommand(repo('epsilon', {}), {});
    const before = registry();
    lines = [];
    await projectFinishSetupCommand('epsilon', { scriptGates: true });
    expect(registry()).toBe(before);
    expect(printed()).toContain('Set quality_gates in projects.yaml to the commands that check this project.');

    lines = [];
    await projectFinishSetupCommand('alpha');
    expect(gatesOf('alpha')).toBeUndefined();
    expect(printed()).toContain('pan project finish-setup alpha --script-gates');
  });
});
