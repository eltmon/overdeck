/**
 * PAN-8058: `pan done` after an install that Overdeck ran. Real git and npm, because
 * `done-preflight.test.ts` mocks `child_process`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../test-requirement-gate.js', () => ({
  runTestRequirementCheck: vi.fn(),
}));

import { runQualityGates } from '../../cloister/validation.js';
import { installWorkspaceDependencies } from '../../cloister/verification-member.js';
import type { ProjectConfig } from '../../projects.js';
import { runPreflightChecks } from '../done-preflight.js';
import { runTestRequirementCheck } from '../test-requirement-gate.js';

const project = { name: 'fixture', path: '/fixture', package_manager: 'npm' } as ProjectConfig;

let repo: string;
let scratch: string;

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
const npm = (...args: string[]) => execFileSync('npm', args, { cwd: repo, stdio: 'pipe' });
const commit = (...paths: string[]) => {
  git('add', ...paths);
  git('commit', '-q', '-m', 'change');
};

beforeEach(() => {
  vi.mocked(runTestRequirementCheck).mockReturnValue(Effect.succeed([]));
  scratch = mkdtempSync(join(tmpdir(), 'preflight-own-install-'));
  const globalConfig = join(scratch, 'gitconfig');
  writeFileSync(globalConfig, '[user]\n\tname = Overdeck Test\n\temail = test@overdeck.local\n[commit]\n\tgpgsign = false\n');
  const env = {
    GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1',
    npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false',
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  repo = join(scratch, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', private: true }));
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  git('init', '-q', '-b', 'main');
  commit('-A');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

const install = () => installWorkspaceDependencies(repo, project, 'test');

async function uncommittedLines(): Promise<string[]> {
  const root = { repoKey: 'r', dir: repo, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: false, gitEnv: { ...process.env } };
  const failures = await runPreflightChecks(repo, 'PAN-1', undefined, [root]);
  const start = failures.indexOf('  Uncommitted changes:');
  return start === -1 ? [] : failures.slice(start + 1).filter((line) => line.startsWith('    '));
}

describe('runPreflightChecks after an install that Overdeck ran (PAN-8058)', () => {
  it('finds nothing uncommitted in a repository without a lock file', async () => {
    expect(await install()).toBe(true);

    expect(await uncommittedLines()).toEqual([]);
  }, 60_000);

  it('finds nothing uncommitted after a plain install gate either', async () => {
    const dependenciesInstalled = await install();

    const [gate] = await runQualityGates({ install: { command: 'npm install' } }, repo, 'pre_push', { dependenciesInstalled });

    expect(gate!.passed).toBe(true);
    expect(await uncommittedLines()).toEqual([]);
  }, 60_000);

  it('still names a committed lock file that the agent changed', async () => {
    npm('install');
    commit('package-lock.json');
    mkdirSync(join(repo, 'local-dep'));
    writeFileSync(join(repo, 'local-dep', 'package.json'), JSON.stringify({ name: 'local-dep', version: '1.0.0' }));
    npm('install', './local-dep');
    commit('package.json', 'local-dep');
    const edited = readFileSync(join(repo, 'package-lock.json'), 'utf8');

    await install();

    expect(readFileSync(join(repo, 'package-lock.json'), 'utf8')).toBe(edited);
    expect(await uncommittedLines()).toEqual(['     M package-lock.json']);
  }, 60_000);

  it('still names an untracked lock file that was there before the install', async () => {
    npm('install');

    await install();

    expect(await uncommittedLines()).toEqual(['    ?? package-lock.json']);
  }, 60_000);

  it('still names another untracked file', async () => {
    writeFileSync(join(repo, 'notes.txt'), 'note\n');

    await install();

    expect(await uncommittedLines()).toEqual(['    ?? notes.txt']);
  }, 60_000);
});
