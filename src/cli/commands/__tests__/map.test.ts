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

describe('pan map impact', () => {
  function writePlan(file: string, files: string[]): void {
    writeFileSync(file, JSON.stringify({
      xBRIEFInfo: { version: '0.8' },
      plan: { id: 'pan-12', title: 'Plan', status: 'proposed', items: [{ id: 'a', title: 'A', status: 'pending', metadata: { files_scope: files } }] },
    }));
  }

  /** The cwd is `<project>/sub`, so `../plan.xbrief.json` names `<project>/plan.xbrief.json`. */
  function enterSubdir(): string {
    const sub = join(project, 'sub');
    mkdirSync(sub, { recursive: true });
    vi.spyOn(process, 'cwd').mockReturnValue(sub);
    return sub;
  }

  it('classifies an existing file as a plan before trying a range', async () => {
    const sub = enterSubdir();
    writePlan(join(project, 'plan.xbrief.json'), []);
    const { classifyImpactTarget } = await import('../map.js');
    expect(await classifyImpactTarget('../plan.xbrief.json', sub)).toEqual({ kind: 'plan', file: join(project, 'plan.xbrief.json') });
    expect(await classifyImpactTarget('pan-12', sub)).toEqual({ kind: 'issue', id: 'PAN-12' });
    expect(await classifyImpactTarget('main..HEAD', sub)).toEqual({ kind: 'range', range: 'main..HEAD' });
    expect(await classifyImpactTarget('whatever', sub)).toEqual({
      kind: 'invalid',
      message: 'cannot read "whatever" as an issue id, a commit range or a plan file',
    });
  });

  it('exits 1 naming a three-dot range', async () => {
    const { mapImpactCommand } = await import('../map.js');
    await mapImpactCommand(['a...b'], {});
    expect(errors).toEqual([expect.stringContaining('"a...b"')]);
    expect(exitMocks.exitCli).toHaveBeenCalledWith(1);
  });

  it('exits 1 naming a --since more than 90 days back', async () => {
    const { mapImpactCommand } = await import('../map.js');
    await mapImpactCommand([], { since: '400d' });
    expect(errors).toEqual([expect.stringContaining('400d')]);
    expect(exitMocks.exitCli).toHaveBeenCalledWith(1);
  });

  it('exits 1 for a --repo the project does not have', async () => {
    const { mapImpactCommand } = await import('../map.js');
    await mapImpactCommand(['main..HEAD'], { repo: 'api' });
    expect(errors).toEqual([expect.stringContaining('--repo "api"')]);
    expect(exitMocks.exitCli).toHaveBeenCalledWith(1);
  });

  it('reads ../plan.xbrief.json as a plan and prints proposed boxes as JSON', async () => {
    enterSubdir();
    writePlan(join(project, 'plan.xbrief.json'), ['src/cli/a.ts', 'docs/x.md']);
    const mapFile = join(root, 'architecture.map.json');
    writeFileSync(mapFile, JSON.stringify(GOOD_MAP));
    const { mapImpactCommand } = await import('../map.js');
    await mapImpactCommand(['../plan.xbrief.json'], { mapFile });
    expect(exitMocks.exitCli).not.toHaveBeenCalled();
    const result = JSON.parse(logs.join('\n'));
    expect(result.boxes[0]).toMatchObject({ boxId: 'cli', state: 'proposed', counts: { made: 0, in_progress: 0, proposed: 1 } });
    expect(result.unmapped.map((change: { path: string }) => change.path)).toEqual(['docs/x.md']);
    expect(result.inputs.plans).toEqual([join(project, 'plan.xbrief.json')]);
  });

  it('prints one line per touched box with --summary', async () => {
    enterSubdir();
    writePlan(join(project, 'plan.xbrief.json'), ['src/cli/a.ts', 'src/lib/b.ts', 'src/lib/c.ts']);
    const mapFile = join(root, 'architecture.map.json');
    writeFileSync(mapFile, JSON.stringify(GOOD_MAP));
    const { mapImpactCommand } = await import('../map.js');
    await mapImpactCommand(['../plan.xbrief.json'], { mapFile, summary: true });
    expect(logs).toEqual([
      'proposed CLI  made 0 · in progress 0 · proposed 1',
      'proposed Library  made 0 · in progress 0 · proposed 2',
      'unmapped: 0',
    ]);
  });
});

describe('pan map impact through buildImpactRequest (PAN-6711)', () => {
  it('names the --since flag when nothing is requested', async () => {
    const { mapImpactCommand } = await import('../map.js');
    await mapImpactCommand([], {});
    expect(errors).toEqual(['nothing to compute: name an issue, a plan file or a range, or pass --since']);
    expect(exitMocks.exitCli).toHaveBeenCalledWith(1);
  });
});

describe('impactViewUrl (PAN-6725 D-3)', () => {
  const fakeProject = { key: 'p', path: '/r/p' };
  const base = 'http://dash.test';
  const params = (url: string | null) => [...new URL(url ?? 'http://none/').searchParams.entries()];

  it('names the project, the map and the issues', async () => {
    const { impactViewUrl } = await import('../map.js');
    const url = impactViewUrl(base, fakeProject, { map: 'architecture' }, { issues: ['PAN-1'], plans: [], ranges: [] });
    expect(url?.startsWith('http://dash.test/architecture-map?')).toBe(true);
    expect(params(url)).toEqual([['project', 'p'], ['map', 'architecture'], ['issue', 'PAN-1']]);
  });

  it('writes a plan relative to the project directory', async () => {
    const { impactViewUrl } = await import('../map.js');
    const url = impactViewUrl(base, fakeProject, {}, { issues: [], plans: ['/r/p/.pan/x.json'], ranges: [] });
    expect(params(url)).toEqual([['project', 'p'], ['plan', '.pan/x.json']]);
  });

  it('is null for a plan outside the project, for --map-file and over the issue cap', async () => {
    const { impactViewUrl } = await import('../map.js');
    expect(impactViewUrl(base, fakeProject, {}, { issues: [], plans: ['/elsewhere/x.json'], ranges: [] })).toBeNull();
    expect(impactViewUrl(base, fakeProject, { mapFile: 'm.json' }, { issues: ['PAN-1'], plans: [], ranges: [] })).toBeNull();
    const issues = Array.from({ length: 11 }, (_, i) => `PAN-${i + 1}`);
    expect(impactViewUrl(base, fakeProject, {}, { issues, plans: [], ranges: [] })).toBeNull();
  });
});

describe('pan map impact view link (PAN-6725)', () => {
  let savedDashboardUrl: string | undefined;
  beforeEach(() => {
    savedDashboardUrl = process.env.OVERDECK_DASHBOARD_URL;
    process.env.OVERDECK_DASHBOARD_URL = 'http://dash.test';
  });
  afterEach(() => {
    if (savedDashboardUrl === undefined) delete process.env.OVERDECK_DASHBOARD_URL;
    else process.env.OVERDECK_DASHBOARD_URL = savedDashboardUrl;
  });

  function writePlanInProject(): string {
    const file = join(project, 'plan.xbrief.json');
    writeFileSync(file, JSON.stringify({
      xBRIEFInfo: { version: '0.8' },
      plan: { id: 'pan-12', title: 'Plan', status: 'proposed', items: [{ id: 'a', title: 'A', status: 'pending', metadata: { files_scope: ['src/cli/a.ts'] } }] },
    }));
    return file;
  }

  it('ends --summary with the view line and carries viewUrl in the JSON', async () => {
    writeMap('architecture', GOOD_MAP);
    const plan = writePlanInProject();
    const { mapImpactCommand } = await import('../map.js');

    await mapImpactCommand([plan], { project: 'demo', summary: true });
    expect(exitMocks.exitCli).not.toHaveBeenCalled();
    const viewLine = logs[logs.length - 1];
    expect(viewLine.startsWith('view: http://dash.test/architecture-map?project=')).toBe(true);

    logs = [];
    await mapImpactCommand([plan], { project: 'demo' });
    const result = JSON.parse(logs.join('\n'));
    expect(result.viewUrl).toBe(viewLine.slice('view: '.length));
    expect([...new URL(result.viewUrl).searchParams.entries()]).toEqual([['project', 'demo'], ['plan', 'plan.xbrief.json']]);
  });
});
