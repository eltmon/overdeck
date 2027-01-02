/**
 * PAN-8573: `buildClassifyLookups` asks for every workspace's spec folder at once,
 * and for each folder once, because reads that wait for each other cost one turn
 * of the event loop each.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const gate = vi.hoisted(() => ({ asked: [] as string[], held: null as Promise<void> | null }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = async (path: string) => {
    if (/feature-.*specs$/.test(path)) {
      gate.asked.push(path);
      await gate.held;
    }
    return actual.readdir(path);
  };
  return { ...actual, default: { ...actual, readdir }, readdir };
});

type ProjectConfig = import('../../projects.js').ProjectConfig;
let project: ProjectConfig | null = null;
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  findProjectByPath: () => project,
}));

const { buildClassifyLookups } = await import('../lookups.js');

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-8573-lookups-'));
  gate.asked = [];
  gate.held = null;
  project = null;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function writeSpec(dir: string, issue: string, files: string[], date = '2026-12-03'): void {
  mkdirSync(dir, { recursive: true });
  const body = JSON.stringify({ plan: { items: [{ id: 'a', status: 'pending', metadata: { files_scope: files } }] } });
  writeFileSync(join(dir, `${date}-${issue}-x.xbrief.json`), body);
}

const build = (nodeIssues: string[]) => buildClassifyLookups(root, {
  labels: () => [],
  nodeIssues,
  issueStates: () => new Map(),
  pullRequestIds: () => null,
  blockerLandings: async () => new Map(),
  agentsDir: join(root, 'agents'),
});

describe('buildClassifyLookups reads (PAN-8573)', () => {
  it('asks for the spec folders of 40 workspaces before one answers, and for each once', async () => {
    const issues = Array.from({ length: 40 }, (_, i) => `PAN-${i + 1}`);
    const specsOf = (issue: string) => join(root, 'workspaces', `feature-${issue.toLowerCase()}`, '.pan', 'specs');
    for (const issue of issues) writeSpec(specsOf(issue), issue, [`src/${issue}.ts`]);
    let open!: () => void;
    gate.held = new Promise((resolve) => { open = resolve; });

    const pending = build(issues);
    await vi.waitFor(() => expect(gate.asked).toHaveLength(40));
    open();
    const lk = await pending;

    expect([...gate.asked].sort()).toEqual(issues.map(specsOf).sort());
    for (const issue of issues) {
      expect(lk.isPlanned(issue)).toBe(true);
      expect(lk.planFilesScope!(issue)).toEqual({ paths: [`src/${issue}.ts`], complete: true });
    }
  });

  it('reads the scope of a node from its workspace also when main has its spec', async () => {
    writeSpec(join(root, '.pan', 'specs'), 'PAN-1', ['src/main.ts']);
    writeSpec(join(root, '.pan', 'specs'), 'PAN-2', ['src/two.ts']);
    writeSpec(join(root, 'workspaces', 'feature-pan-1', '.pan', 'specs'), 'PAN-1', ['src/old.ts']);
    writeSpec(join(root, 'workspaces', 'feature-pan-1', '.pan', 'specs'), 'PAN-1', ['src/new.ts'], '2026-12-09');
    mkdirSync(join(root, 'workspaces', 'feature-pan-3'), { recursive: true });

    const lk = await build(['PAN-1', 'PAN-2', 'PAN-3']);

    expect(['PAN-1', 'PAN-2', 'PAN-3'].map((id) => lk.isPlanned(id))).toEqual([true, true, false]);
    expect(lk.planFilesScope!('PAN-1')?.paths).toEqual(['src/new.ts']);
    expect(lk.planFilesScope!('PAN-2')?.paths).toEqual(['src/two.ts']);
    expect(lk.planFilesScope!('PAN-3')).toBeNull();
  });

  it('reads a polyrepo workspace in its plan-home repo, once', async () => {
    project = {
      name: 'Mind Your Now',
      path: root,
      pan_records: { repo: 'infra' },
      workspace: { repos: [{ name: 'infra', path: 'infra' }] },
    } as ProjectConfig;
    const specs = join(root, 'workspaces', 'feature-min-1', 'infra', '.pan', 'specs');
    writeSpec(specs, 'MIN-1', ['api/a.ts']);

    const lk = await build(['MIN-1']);

    expect(gate.asked).toEqual([specs]);
    expect(lk.isPlanned('MIN-1')).toBe(true);
    expect(lk.planFilesScope!('MIN-1')).toEqual({ paths: ['api/a.ts'], complete: true });
  });
});
