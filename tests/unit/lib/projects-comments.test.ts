import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Effect } from 'effect';

const { TEST_HOME } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path') as typeof import('node:path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os') as typeof import('node:os');
  return { TEST_HOME: join(tmpdir(), `projects-comments-test-${process.pid}`) };
});

vi.mock('../../../src/lib/paths.js', async () => {
  const real = await vi.importActual<typeof import('../../../src/lib/paths.js')>('../../../src/lib/paths.js');
  return { ...real, OVERDECK_HOME: TEST_HOME, CONFIG_DIR: TEST_HOME };
});

import {
  getProjectSync,
  initializeProjectsConfig,
  invalidateProjectsConfigCache,
  listProjectsAsync,
  loadProjectsConfig,
  loadProjectsConfigSync,
  PROJECTS_CONFIG_FILE,
  registerProject,
  renameProject,
  saveProjectsConfig,
  setProjectAutoMergeDefault,
  unregisterProject,
} from '../../../src/lib/projects.js';

const REGISTRY = `# My projects
projects:
  # the first one
  a:
    name: A # short
    path: /p/a
    workspace:
      type: monorepo
      # deeper note of a
  # keep: used by the demo
  b:
    name: B
    path: /p/b # moved in May
# end
`;

const text = () => readFileSync(PROJECTS_CONFIG_FILE, 'utf8');
const write = (content: string) => {
  writeFileSync(PROJECTS_CONFIG_FILE, content);
  invalidateProjectsConfigCache();
};

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  expect(PROJECTS_CONFIG_FILE.startsWith(TEST_HOME)).toBe(true);
  mkdirSync(TEST_HOME, { recursive: true });
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  invalidateProjectsConfigCache();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('comments in projects.yaml', () => {
  it('survive registering, renaming, changing and removing a project', async () => {
    write(REGISTRY);

    registerProject('c', { name: 'C', path: '/p/c' });
    const added = REGISTRY.replace('# end\n', '  c:\n    name: C\n    path: /p/c\n# end\n');
    expect(text()).toBe(added);

    await renameProject('a', 'Alpha');
    const renamed = added.replace('name: A # short', 'name: Alpha # short');
    expect(text()).toBe(renamed);

    await setProjectAutoMergeDefault('b', 'hold');
    const changed = renamed.replace('# moved in May\n', '# moved in May\n    auto_merge_default: hold\n');
    expect(text()).toBe(changed);

    expect(unregisterProject('a')).toBe(true);
    expect(text()).toBe(
      changed.slice(0, changed.indexOf('  a:\n')) + changed.slice(changed.indexOf('  # keep: used by the demo\n')),
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('survive saving the whole registry', () => {
    write(REGISTRY);
    const config = structuredClone(loadProjectsConfigSync());
    config.projects.b.name = 'Beta';
    saveProjectsConfig(config);
    expect(text()).toBe(REGISTRY.replace('name: B\n', 'name: Beta\n'));
  });

  it('writes a file that does not exist yet without a warning', () => {
    saveProjectsConfig({ projects: {} });
    expect(text()).toBe('projects: {}\n');
    expect(warn).not.toHaveBeenCalled();
  });

  it('registers the first two projects in the file that pan project init writes', async () => {
    initializeProjectsConfig();
    const initial = text();
    expect(loadProjectsConfigSync().projects).toEqual({});
    invalidateProjectsConfigCache();
    expect((await Effect.runPromise(loadProjectsConfig())).projects).toEqual({});

    registerProject('first', { name: 'First', path: '/p/first' });
    const one = initial.replace('\nprojects:\n', '\nprojects:\n  first:\n    name: First\n    path: /p/first\n');
    expect(one).not.toBe(initial);
    expect(text()).toBe(one);

    registerProject('second', { name: 'Second', path: '/p/second' });
    expect(text()).toBe(`${one}\n  second:\n    name: Second\n    path: /p/second\n`);
    expect((await listProjectsAsync()).map(project => project.key)).toEqual(['first', 'second']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('still refuses a projects value that is not a map', () => {
    write('projects: none\n');
    expect(() => registerProject('a', { name: 'A', path: '/p/a' })).toThrow('projects mapping');
    expect(text()).toBe('projects: none\n');
  });

  it('warns once when a change cannot keep the comments', () => {
    write('# top\nprojects:\n  a:\n    name: A\n    path: /p/a\n    env: &env\n      X: "1"\n  b:\n    name: B\n    path: /p/b\n    env: *env\n');
    unregisterProject('a');
    expect(getProjectSync('b')).toEqual({ name: 'B', path: '/p/b', env: { X: '1' } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'projects.yaml: this change could not keep the comments and layout; the file was written from its values.',
    );
  });
});
