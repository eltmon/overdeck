import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';

const mockDecideProjectArtifactCommit = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/lib/overdeck/project-artifact-policy.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../src/lib/overdeck/project-artifact-policy.js')>(
    '../../../../src/lib/overdeck/project-artifact-policy.js',
  );
  return { ...actual, decideProjectArtifactCommit: mockDecideProjectArtifactCommit };
});

import {
  finishScopeTransition,
  resolveScopeTarget,
} from '../../../../src/cli/commands/scope.js';
import { invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE } from '../../../../src/lib/projects.js';

const execFileAsync = promisify(execFile);

let TEST_DIR: string;

beforeEach(() => {
  TEST_DIR = mkdtempSync(join(tmpdir(), 'scope-plan-home-'));
  mockDecideProjectArtifactCommit.mockReset().mockResolvedValue({ commit: true, basis: 'config', branch: 'main' });
});

afterEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('resolveScopeTarget (PAN-4225)', () => {
  it('ac1: uses the workspace as planHome with onMain false when it exists', () => {
    const workspaceDir = join(TEST_DIR, 'workspaces', 'feature-pan-9');
    mkdirSync(workspaceDir, { recursive: true });

    const target = resolveScopeTarget(TEST_DIR, 'PAN-9');

    expect(target.planHome).toBe(workspaceDir);
    expect(target.onMain).toBe(false);
  });

  it('ac1: falls back to the primary checkout with onMain true when there is no workspace', () => {
    const target = resolveScopeTarget(TEST_DIR, 'PAN-9');

    expect(target.planHome).toBe(TEST_DIR);
    expect(target.onMain).toBe(true);
  });
});

describe('finishScopeTransition (PAN-4225)', () => {
  it('ac2: commits only the transitioned spec file and returns a warning instead of throwing when there is no upstream', async () => {
    await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: TEST_DIR });
    await execFileAsync('git', ['config', 'user.email', 'test@test.local'], { cwd: TEST_DIR });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: TEST_DIR });
    writeFileSync(join(TEST_DIR, 'README.md'), '# test\n');
    await execFileAsync('git', ['add', 'README.md'], { cwd: TEST_DIR });
    await execFileAsync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: TEST_DIR });

    const specDir = join(TEST_DIR, '.pan', 'specs');
    mkdirSync(specDir, { recursive: true });
    const targetSpecPath = join(specDir, 'PAN-9.xbrief.json');
    writeFileSync(targetSpecPath, '{}\n', 'utf-8');
    // A stray modified spec from another issue (PAN-4224) that must NOT be
    // swept into this commit.
    writeFileSync(join(specDir, 'PAN-10.xbrief.json'), '{}\n', 'utf-8');

    const warning = await finishScopeTransition(
      { planHome: TEST_DIR, onMain: true },
      targetSpecPath,
      'scope: approve PAN-9 xBRIEF',
    );

    expect(typeof warning === 'string' || warning === null).toBe(true);
    const { stdout: log } = await execFileAsync('git', ['log', '--format=%H'], { cwd: TEST_DIR });
    expect(log.trim().split('\n')).toHaveLength(2);
    const { stdout: changed } = await execFileAsync('git', ['diff', '--name-only', 'HEAD~1', 'HEAD'], { cwd: TEST_DIR });
    const changedPaths = changed.trim().split('\n').filter(Boolean);
    expect(changedPaths).toEqual(['.pan/specs/PAN-9.xbrief.json']);
    const { stdout: status } = await execFileAsync('git', ['status', '--porcelain'], { cwd: TEST_DIR });
    expect(status).toContain('PAN-10.xbrief.json');
  });

  it('ac3: returns null and succeeds outside a git repository when onMain is false', async () => {
    const warning = await finishScopeTransition(
      { planHome: TEST_DIR, onMain: false },
      join(TEST_DIR, '.pan', 'specs', 'PAN-9.xbrief.json'),
      'scope: approve PAN-9 xBRIEF',
    );

    expect(warning).toBeNull();
    expect(existsSync(join(TEST_DIR, '.git'))).toBe(false);
  });

  it('PAN-6945: a kept-local decision returns the kept-local line and adds no commit', async () => {
    mockDecideProjectArtifactCommit.mockResolvedValue({ commit: false, basis: 'upstream', reason: 'main has no upstream' });
    await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: TEST_DIR });
    await execFileAsync('git', ['config', 'user.email', 'test@test.local'], { cwd: TEST_DIR });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: TEST_DIR });
    writeFileSync(join(TEST_DIR, 'README.md'), '# test\n');
    await execFileAsync('git', ['add', 'README.md'], { cwd: TEST_DIR });
    await execFileAsync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: TEST_DIR });
    const { stdout: before } = await execFileAsync('git', ['log', '--format=%H'], { cwd: TEST_DIR });

    const specDir = join(TEST_DIR, '.pan', 'specs');
    mkdirSync(specDir, { recursive: true });
    const specPath = join(specDir, 'PAN-9.xbrief.json');
    writeFileSync(specPath, '{}\n', 'utf-8');

    const warning = await finishScopeTransition({ planHome: TEST_DIR, onMain: true }, specPath, 'scope: approve PAN-9 xBRIEF');

    expect(warning).toContain('xBRIEF spec saved in');
    const { stdout: after } = await execFileAsync('git', ['log', '--format=%H'], { cwd: TEST_DIR });
    expect(after.trim().split('\n')).toHaveLength(before.trim().split('\n').length);
  });

  it('PAN-6961: resolveScopeTarget names the registered project, and finishScopeTransition asks the policy about it', async () => {
    const appRoot = join(TEST_DIR, 'app');
    const infraRoot = join(appRoot, 'infra');
    mkdirSync(infraRoot, { recursive: true });
    const projectsBefore = existsSync(PROJECTS_CONFIG_FILE) ? readFileSync(PROJECTS_CONFIG_FILE, 'utf8') : null;
    try {
      mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
      writeFileSync(PROJECTS_CONFIG_FILE, [
        'projects:',
        '  app:',
        '    name: App',
        `    path: ${appRoot}`,
        '    issue_prefix: APP',
        '    pan_records:',
        '      repo: infra',
        '    workspace:',
        '      type: polyrepo',
        '      repos:',
        '        - name: infra',
        '          path: infra',
        '  infra:',
        '    name: Infra',
        `    path: ${infraRoot}`,
        '    issue_prefix: INF',
        '',
      ].join('\n'));
      invalidateProjectsConfigCache();

      const target = resolveScopeTarget(appRoot, 'APP-9');

      expect(target.planHome).toBe(infraRoot);
      expect(target.onMain).toBe(true);
      expect(target.project).toEqual(expect.objectContaining({ name: 'App' }));

      mockDecideProjectArtifactCommit.mockResolvedValue({ commit: false, basis: 'config', reason: 'x' });
      await finishScopeTransition(target, join(infraRoot, '.pan', 'specs', 'APP-9.xbrief.json'), 'scope: approve APP-9 xBRIEF');

      expect(mockDecideProjectArtifactCommit).toHaveBeenCalledWith(infraRoot, { project: expect.objectContaining({ name: 'App' }) });
    } finally {
      if (projectsBefore === null) rmSync(PROJECTS_CONFIG_FILE, { force: true });
      else writeFileSync(PROJECTS_CONFIG_FILE, projectsBefore);
      invalidateProjectsConfigCache();
    }
  });
});
