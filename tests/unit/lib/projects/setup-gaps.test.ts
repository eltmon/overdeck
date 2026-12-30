/** PAN-8059: what a registered project still needs, from real files and a real registry. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

const { TEST_HOME } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join: j } = require('node:path') as typeof import('node:path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os') as typeof import('node:os');
  return { TEST_HOME: j(tmpdir(), `setup-gaps-test-${process.pid}`) };
});

vi.mock('../../../../src/lib/paths.js', async () => {
  const real = await vi.importActual<typeof import('../../../../src/lib/paths.js')>('../../../../src/lib/paths.js');
  return { ...real, OVERDECK_HOME: TEST_HOME, CONFIG_DIR: TEST_HOME };
});

import { PROJECTS_CONFIG_FILE, registerProject, type ProjectConfig } from '../../../../src/lib/projects.js';
import { findProjectSetupGaps, writeFittingGates } from '../../../../src/lib/projects/setup-gaps.js';

const root = join(TEST_HOME, 'app');
const app = (extra: Partial<ProjectConfig> = {}): ProjectConfig => ({ name: 'App', path: root, issue_prefix: 'APP', ...extra });
const packageJson = (scripts: Record<string, string>) => writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts }));
const workflow = (content: string) => {
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), content);
};

const RUNS_SCRIPTS = 'This project sets no quality_gates, so verification runs npm run typecheck and npm run lint.';
const SET_THEM = 'Set quality_gates in projects.yaml to the commands that check this project.';
const TEST_GATE = "This project sets no quality_gates, so verification runs Overdeck's default gates. The default test gate also runs Overdeck's own dashboard tests, so it fails here.";
const ALL = { typecheck: 'tsc', lint: 'eslint .', test: 'vitest run' };
const TEST_JOB = 'on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n';

beforeEach(() => mkdirSync(join(root, '.git'), { recursive: true }));
afterEach(() => rmSync(TEST_HOME, { recursive: true, force: true }));

describe('findProjectSetupGaps', () => {
  it('names the missing tracker, the missing scripts and the script that fits', async () => {
    packageJson({ test: 'vitest run', build: 'tsc' });
    expect(await findProjectSetupGaps(app())).toEqual({
      tracker: 'This project names no issue tracker, so Overdeck looks for its APP issues in Linear. An issue needs a tracker before work on it can start. If they are elsewhere, set tracker in projects.yaml: github with github_repo: owner/repo, gitlab with gitlab_repo, jira, or rally with rally_project.',
      gates: {
        message: `${RUNS_SCRIPTS} package.json has no typecheck or lint script, so every issue would fail there.`,
        fitting: [{ name: 'test', command: 'npm run test' }],
      },
    });
  });

  it.each<[string, Partial<ProjectConfig>]>([
    ['a GitHub repository', { github_repo: 'acme/app' }],
    ['a GitLab repository', { tracker: 'gitlab', gitlab_repo: 'acme/app' }],
    ['Jira', { tracker: 'jira' }],
    ['Linear', { tracker: 'linear' }],
    ['a Rally project', { rally_project: '/project/1' }],
  ])('reports no missing tracker for %s', async (_name, extra) => {
    expect((await findProjectSetupGaps(app(extra))).tracker).toBeNull();
  });

  it('names only the script that is missing', async () => {
    packageJson({ lint: 'eslint .' });
    expect((await findProjectSetupGaps(app())).gates).toEqual({
      message: `${RUNS_SCRIPTS} package.json has no typecheck script, so every issue would fail there.`,
      fitting: [{ name: 'lint', command: 'npm run lint' }],
    });
  });

  it('says to set the gates when there is no package.json', async () => {
    expect((await findProjectSetupGaps(app())).gates).toEqual({
      message: `${RUNS_SCRIPTS} This folder has no package.json, so every issue would fail there. ${SET_THEM}`,
      fitting: [],
    });
  });

  it.each([
    ['the test script of npm init', JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } })],
    ['a package.json that does not parse', '{'],
    ['a package.json without scripts', 'null'],
  ])('offers nothing for %s', async (_name, content) => {
    writeFileSync(join(root, 'package.json'), content);
    expect((await findProjectSetupGaps(app())).gates).toEqual({
      message: `${RUNS_SCRIPTS} package.json has no typecheck or lint script, so every issue would fail there. ${SET_THEM}`,
      fitting: [],
    });
  });

  it('reports the default test gate unless a workflow runs a test job on pull requests', async () => {
    packageJson(ALL);
    const github = app({ github_repo: 'acme/app' });
    const gap = {
      message: TEST_GATE,
      fitting: [
        { name: 'typecheck', command: 'npm run typecheck' },
        { name: 'lint', command: 'npm run lint' },
        { name: 'test', command: 'npm run test' },
      ],
    };
    expect((await findProjectSetupGaps(github)).gates).toEqual(gap);

    workflow('on: release\njobs:\n  publish:\n    runs-on: ubuntu-latest\n');
    expect((await findProjectSetupGaps(github)).gates).toEqual(gap);

    workflow(TEST_JOB);
    expect(await findProjectSetupGaps(github)).toEqual({ tracker: null, gates: null });
    expect((await findProjectSetupGaps({ ...github, push_policy: 'never' })).gates).toEqual(gap);
  });

  it('leaves own gates alone, and reads an empty map as none', async () => {
    expect((await findProjectSetupGaps(app({ quality_gates: { unit: { command: 'make test' } } }))).gates).toBeNull();
    expect((await findProjectSetupGaps(app({ quality_gates: {} }))).gates).not.toBeNull();
  });

  it('reports nothing for a plain folder, and no gates for a multi-repo project', async () => {
    rmSync(join(root, '.git'), { recursive: true });
    expect(await findProjectSetupGaps(app())).toEqual({ tracker: null, gates: null });
    expect(await findProjectSetupGaps(app({ workspace: { type: 'polyrepo', repos: [] } }))).toEqual({
      tracker: expect.stringContaining('names no issue tracker'),
      gates: null,
    });
  });
});

describe('writeFittingGates', () => {
  const text = () => readFileSync(PROJECTS_CONFIG_FILE, 'utf8');

  it('writes exactly the gates that fit, once', async () => {
    packageJson({ test: 'vitest run', lint: 'eslint .' });
    registerProject('app', app());
    expect(await writeFittingGates('app')).toBe('written');
    expect(parse(text())).toEqual({
      projects: { app: { ...app(), quality_gates: { lint: { command: 'npm run lint' }, test: { command: 'npm run test' } } } },
    });

    const written = text();
    expect(await writeFittingGates('app')).toBe('already-set');
    expect(text()).toBe(written);
  });

  it('writes nothing when no script fits', async () => {
    registerProject('app', app());
    const before = text();
    expect(await writeFittingGates('app')).toBe('none-fit');
    expect(text()).toBe(before);
  });
});
