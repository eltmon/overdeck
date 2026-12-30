/** PAN-8021: `pan project add` offers push_policy never for a repository without a remote. Real git, real registry. */
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import { makeRepo } from '../../helpers/stays-local-repo.js';

const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-add-${process.pid}`;
  process.env.HOME = dir;
  process.env.OVERDECK_HOME = `${dir}/.overdeck`;
  return dir;
});
vi.mock('../../../src/lib/workspaces/create.js', () => ({ resolveWorkspaceCreateIntent: vi.fn(async () => ({ findings: [], warnings: [] })), performWorkspaceCreate: vi.fn(async () => ({ workspaceId: 'main' })) }));
vi.mock('../../../src/lib/workspaces/resolver.js', async (importOriginal) => ({ ...(await importOriginal<object>()), getMainWorkspace: () => null }));

const { projectAddCommand } = await import('../../../src/cli/commands/project.js');

let printed: string[];
const policyOf = (key: string) => (parse(readFileSync(join(home, '.overdeck', 'projects.yaml'), 'utf8')) as { projects: Record<string, { push_policy?: string }> }).projects[key]?.push_policy;

beforeAll(() => {
  mkdirSync(join(home, '.overdeck'), { recursive: true });
  makeRepo(join(home, 'alpha'));
  makeRepo(join(home, 'beta'));
  makeRepo(join(home, 'gamma'), 'https://github.com/own/gamma.git');
});
beforeEach(() => {
  printed = [];
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { printed.push(String(line ?? '')); });
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { printed.push(String(line ?? '')); });
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('pan project add (never-policy.ac5)', () => {
  it('prints the suggestion for a repository without a remote, and leaves the policy as it is', async () => {
    await projectAddCommand(join(home, 'alpha'), { linearTeam: 'ALPHA' });
    expect(printed.join('\n'), printed.join('\n')).toContain('This repository has no remote.');
    expect(printed.join('\n')).toContain('--stays-local');
    expect(policyOf('alpha')).toBeUndefined();
  });

  it('writes push_policy: never with --stays-local', async () => {
    await projectAddCommand(join(home, 'beta'), { linearTeam: 'BETA', staysLocal: true });
    expect(policyOf('beta')).toBe('never');
    expect(printed.join('\n')).toContain('there is no other copy of it');
    expect(printed.join('\n')).not.toContain('This repository has no remote.');
  });

  it('suggests nothing for a repository with a remote', async () => {
    await projectAddCommand(join(home, 'gamma'), { linearTeam: 'GAMMA' });
    expect(printed.join('\n')).not.toContain('--stays-local');
    expect(policyOf('gamma')).toBeUndefined();
  });
});
