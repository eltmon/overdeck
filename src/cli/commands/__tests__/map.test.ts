/**
 * PAN-6658 WI-10 / WI-11: `pan map` commands over temp project directories.
 * Project lookups and the CLI exit are mocked; the arch-map library is real.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const projectsMocks = vi.hoisted(() => ({
  getProjectSync: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  resolveProjectKeyForCwdAsync: vi.fn(),
}));
vi.mock('../../../lib/projects.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/projects.js')>('../../../lib/projects.js');
  return { ...actual, ...projectsMocks };
});

const exitMocks = vi.hoisted(() => ({ exitCli: vi.fn(async () => undefined as never) }));
vi.mock('../../exit.js', () => exitMocks);

let root: string;
let project: string;
let logs: string[];
let errors: string[];

const GOOD_MAP = {
  version: 1,
  name: 'architecture',
  title: 'Demo',
  boxes: [
    { id: 'cli', label: 'CLI', paths: [{ globs: ['src/cli/**'] }] },
    { id: 'lib', label: 'Library', paths: [{ globs: ['src/lib/**'] }] },
  ],
  edges: [{ from: 'cli', to: 'lib' }],
};

function writeMap(name: string, body: unknown): string {
  const dir = join(project, '.pan', 'maps');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.map.json`);
  writeFileSync(file, JSON.stringify(body));
  return file;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6658-map-cli-'));
  project = join(root, 'demo');
  mkdirSync(project, { recursive: true });
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    logs.push(String(line));
  });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    errors.push(String(line));
  });
  exitMocks.exitCli.mockClear();
  projectsMocks.getProjectSync.mockReset();
  projectsMocks.getProjectSync.mockImplementation((key: string) => (key === 'demo' ? { name: 'demo', path: project } : null));
  projectsMocks.resolveProjectFromIssueSync.mockReset();
  projectsMocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'demo', projectName: 'demo', projectPath: project });
  projectsMocks.resolveProjectKeyForCwdAsync.mockReset();
  projectsMocks.resolveProjectKeyForCwdAsync.mockResolvedValue('demo');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('pan map validate', () => {
  it('prints the box and edge counts for a good file', async () => {
    const { mapValidateCommand } = await import('../map.js');
    await mapValidateCommand(writeMap('architecture', GOOD_MAP), {});
    expect(logs).toEqual(['valid: 2 boxes, 1 edges']);
    expect(exitMocks.exitCli).not.toHaveBeenCalled();
  });

  it('prints each error with its location and exits 1 for a bad file', async () => {
    const { mapValidateCommand } = await import('../map.js');
    const file = writeMap('bad', { ...GOOD_MAP, boxes: [{ ...GOOD_MAP.boxes[0], kind: 'database' }, GOOD_MAP.boxes[1]] });
    await mapValidateCommand(file, {});
    expect(errors).toEqual([expect.stringMatching(/^boxes\[0\]\.kind: /)]);
    expect(exitMocks.exitCli).toHaveBeenCalledWith(1);
  });

  it('validates without repo checks outside a project', async () => {
    projectsMocks.resolveProjectKeyForCwdAsync.mockResolvedValue(null);
    const { mapValidateCommand } = await import('../map.js');
    await mapValidateCommand(writeMap('architecture', GOOD_MAP), {});
    expect(logs).toEqual(['valid: 2 boxes, 1 edges']);
  });

  it('exits 1 for an unknown --project', async () => {
    const { mapValidateCommand } = await import('../map.js');
    await mapValidateCommand(writeMap('architecture', GOOD_MAP), { project: 'nope' });
    expect(errors).toEqual(['unknown project "nope"']);
    expect(exitMocks.exitCli).toHaveBeenCalledWith(1);
  });
});

describe('pan map list', () => {
  it('prints the summaries as JSON', async () => {
    writeMap('architecture', GOOD_MAP);
    const { mapListCommand } = await import('../map.js');
    await mapListCommand({});
    const summaries = JSON.parse(logs.join('\n'));
    expect(summaries).toEqual([
      { name: 'architecture', title: 'Demo', file: join(project, '.pan', 'maps', 'architecture.map.json'), boxes: 2, edges: 1, errors: [] },
    ]);
  });

  it('exits 1 when no project resolves', async () => {
    projectsMocks.resolveProjectKeyForCwdAsync.mockResolvedValue(null);
    const { mapListCommand } = await import('../map.js');
    await mapListCommand({});
    expect(errors[0]).toContain('no project');
    expect(exitMocks.exitCli).toHaveBeenCalledWith(1);
  });
});

describe('pan map show', () => {
  it('prints the default map with repo keys filled in', async () => {
    writeMap('architecture', GOOD_MAP);
    writeMap('other', { ...GOOD_MAP, name: 'other' });
    const { mapShowCommand } = await import('../map.js');
    await mapShowCommand(undefined, {});
    const map = JSON.parse(logs.join('\n'));
    expect(map.name).toBe('architecture');
    expect(map.boxes[0].paths[0].repo).toBe('demo');
  });

  it('exits 1 with the errors when the map does not exist', async () => {
    const { mapShowCommand } = await import('../map.js');
    await mapShowCommand('missing', {});
    expect(errors[0]).toContain('missing.map.json');
    expect(exitMocks.exitCli).toHaveBeenCalledWith(1);
  });
});
