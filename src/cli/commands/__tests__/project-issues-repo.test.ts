/**
 * PAN-8091: `pan project issues-repo <key> [owner/repo] [--remove]`. A real projects.yaml; GitHub is mocked.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const github = vi.hoisted(() => ({ rest: vi.fn() }));
vi.mock('../../../lib/github-quota/github-rest.js', async (original) => ({ ...(await original<object>()), githubRest: github.rest }));
vi.mock('../../exit.js', () => ({ exitCli: async (code: number) => { throw new Error(`exit ${code}`); } }));

import { OVERDECK_HOME } from '../../../lib/paths.js';
import { getProjectSync, invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../../lib/projects.js';
import { projectIssuesRepoCommand } from '../project-issues-repo.js';

let root: string;
let out: string[];
let err: string[];

const register = (issuesRepo?: string) => saveProjectsConfig({
  projects: { web: { name: 'Web', path: root, issue_prefix: 'WEB', github_repo: 'acme/web', ...(issuesRepo ? { issues_repo: issuesRepo } : {}) } },
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'project-issues-repo-'));
  mkdirSync(OVERDECK_HOME, { recursive: true });
  github.rest.mockReset().mockImplementation(async () => ({ status: 200, body: { private: false }, nextPath: null }));
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(args.map(String).join(' ')); });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(root, { recursive: true, force: true });
  invalidateProjectsConfigCache();
});

describe('pan project issues-repo', () => {
  it('saves a repository, says what a number means now and that it is public', async () => {
    register();
    await projectIssuesRepoCommand('web', 'acme/tickets');
    expect(getProjectSync('web')?.issues_repo).toBe('acme/tickets');
    expect(out.join('\n')).toContain('web: tickets in acme/tickets, code in acme/web. WEB-12 now means issue 12 of acme/tickets.');
    expect(out.join('\n')).toContain('acme/tickets is public. Everyone can read the tickets in it.');
  });

  it('prints the setting without a value and removes it with --remove, without a GitHub read', async () => {
    register('acme/tickets');
    await projectIssuesRepoCommand('web', undefined);
    expect(out.join('\n')).toBe('web: tickets in acme/tickets, code in acme/web.');
    await projectIssuesRepoCommand('web', undefined, { remove: true });
    expect(out.at(-1)).toContain('web: tickets in acme/web, the same as the code. WEB-12 now means issue 12 of acme/web.');
    expect(readFileSync(PROJECTS_CONFIG_FILE, 'utf-8')).not.toContain('issues_repo');
    expect(github.rest).not.toHaveBeenCalled();
  });

  it.each<[string, string | undefined, { remove?: boolean }]>([
    ['set', 'acme/other', {}],
    ['removed', undefined, { remove: true }],
  ])('exits 1 and names the open workspaces when the value is %s', async (_name, value, options) => {
    register('acme/tickets');
    for (const name of ['feature-web-3', 'feature-web-9-strike']) {
      mkdirSync(join(root, 'workspaces', name), { recursive: true });
      writeFileSync(join(root, 'workspaces', name, 'README.md'), 'x');
    }
    await expect(projectIssuesRepoCommand('web', value, options)).rejects.toThrow('exit 1');
    expect(err.join('\n')).toContain('web has open workspaces: WEB-3, WEB-9. Finish or remove them first.');
    expect(getProjectSync('web')?.issues_repo).toBe('acme/tickets');
  });

  it('exits 1 for an unknown project, and for a value together with --remove', async () => {
    register('acme/tickets');
    await expect(projectIssuesRepoCommand('nope', undefined)).rejects.toThrow('exit 1');
    await expect(projectIssuesRepoCommand('web', 'acme/other', { remove: true })).rejects.toThrow('exit 1');
    expect(err.join('\n')).toContain('Unknown project: nope');
    expect(getProjectSync('web')?.issues_repo).toBe('acme/tickets');
  });
});
