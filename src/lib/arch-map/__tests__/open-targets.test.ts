/**
 * PAN-6711 WI-3: open targets per D-5. Pure cases for openTargetFor, and
 * temp-dir cases for attachOpenTargets (workspace copies, a symlinked
 * project directory).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ImpactChange, ImpactResult, ImpactSource } from '@overdeck/contracts';

import { attachOpenTargets, openTargetFor } from '../open-targets.js';
import type { OpenRoots } from '../open-targets.js';

const PROJECT = '/srv/p';
const WS = '/srv/p/workspaces/feature-pan-1';

const SOURCES = {
  workspace: { kind: 'workspace', issueId: 'PAN-1', repo: 'p', workspace: WS, uncommitted: false },
  openPr: { kind: 'pull-request', issueId: 'PAN-1', repo: 'p', url: 'https://x/pr/1', state: 'open' },
  mergedPr: { kind: 'pull-request', issueId: 'PAN-1', repo: 'p', url: 'https://x/pr/1', state: 'merged' },
  planItem: { kind: 'plan-item', issueId: 'PAN-1', plan: 'plan', itemId: 'a', itemTitle: 'A' },
  commit: { kind: 'commit', repo: 'p', sha: 'abc', subject: 's', authoredAt: '2026-12-01T00:00:00Z' },
} satisfies Record<string, ImpactSource>;

function change(path: string, source: ImpactSource, absolutePath: string | null = null): ImpactChange {
  return { state: 'made', repo: 'p', path, absolutePath, source };
}

const pureRoots: OpenRoots = {
  projectKey: 'p',
  projectRoot: PROJECT,
  issues: new Map([['PAN-1', { root: WS, repoDirs: new Map([['p', WS]]) }]]),
};

describe('openTargetFor', () => {
  it('prefers the workspace copy for a plan item that exists in both places', () => {
    const target = openTargetFor(
      change('src/a.ts', SOURCES.planItem, `${PROJECT}/src/a.ts`),
      { workspaceCopy: `${WS}/src/a.ts`, canonical: `${PROJECT}/src/a.ts` },
      pureRoots,
    );
    expect(target).toEqual({ rootId: 'issue:PAN-1', path: 'src/a.ts' });
  });

  it('falls back to the project for a plan item only in the primary checkout', () => {
    const target = openTargetFor(
      change('src/a.ts', SOURCES.planItem, `${PROJECT}/src/a.ts`),
      { workspaceCopy: null, canonical: `${PROJECT}/src/a.ts` },
      pureRoots,
    );
    expect(target).toEqual({ rootId: 'project:p', path: 'src/a.ts' });
  });

  it('uses the project for merged-PR and commit changes even when a workspace copy exists', () => {
    const files = { workspaceCopy: `${WS}/src/a.ts`, canonical: `${PROJECT}/src/a.ts` };
    expect(openTargetFor(change('src/a.ts', SOURCES.mergedPr, `${PROJECT}/src/a.ts`), files, pureRoots))
      .toEqual({ rootId: 'project:p', path: 'src/a.ts' });
    expect(openTargetFor(change('src/a.ts', SOURCES.commit, `${PROJECT}/src/a.ts`), files, pureRoots))
      .toEqual({ rootId: 'project:p', path: 'src/a.ts' });
  });

  it('returns null for a glob, a path outside both roots, and a missing file', () => {
    expect(openTargetFor(change('src/**/*.ts', SOURCES.planItem), { workspaceCopy: null, canonical: null }, pureRoots)).toBeNull();
    expect(openTargetFor(change('x.ts', SOURCES.commit, '/elsewhere/x.ts'), { workspaceCopy: null, canonical: '/elsewhere/x.ts' }, pureRoots))
      .toBeNull();
    expect(openTargetFor(change('src/a.ts', SOURCES.openPr), { workspaceCopy: null, canonical: null }, pureRoots)).toBeNull();
  });

  it('returns null for the root itself', () => {
    expect(openTargetFor(change('.', SOURCES.commit, PROJECT), { workspaceCopy: null, canonical: PROJECT }, pureRoots)).toBeNull();
  });
});

describe('attachOpenTargets', () => {
  let root: string;
  let project: string;
  let workspace: string;

  function touch(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'x');
  }

  function result(changes: ImpactChange[], unmapped: ImpactChange[] = []): ImpactResult {
    return {
      projectKey: 'p',
      map: { name: 'architecture', title: 'Demo', file: join(project, '.pan/maps/architecture.map.json') },
      generatedAt: '2026-12-18T00:00:00.000Z',
      inputs: { issues: ['PAN-1'], plans: [], ranges: [], repo: null, since: null },
      boxes: [{ boxId: 'lib', label: 'Library', state: 'made', counts: { made: 1, in_progress: 1, proposed: 0 }, changes }],
      unmapped,
      warnings: ['w'],
    };
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6711-open-')));
    project = join(root, 'p');
    workspace = join(root, 'p', 'workspaces', 'feature-pan-1');
    mkdirSync(workspace, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function roots(projectRoot = project): OpenRoots {
    return { projectKey: 'p', projectRoot, issues: new Map([['PAN-1', { root: workspace, repoDirs: new Map([['p', workspace]]) }]]) };
  }

  it('opens an open-PR file that exists only in the workspace from the issue root', async () => {
    touch(join(workspace, 'src', 'lib', 'a.ts'));
    const response = await attachOpenTargets(result([change('src/lib/a.ts', SOURCES.openPr, null)]), roots());
    expect(response.boxes[0].changes[0].open).toEqual({ rootId: 'issue:PAN-1', path: 'src/lib/a.ts' });
  });

  it('opens a workspace change from the issue root, and an unmapped commit from the project', async () => {
    touch(join(workspace, 'src', 'b.ts'));
    touch(join(project, 'docs', 'x.md'));
    const response = await attachOpenTargets(
      result([change('src/b.ts', SOURCES.workspace, join(workspace, 'src', 'b.ts'))], [change('docs/x.md', SOURCES.commit, join(project, 'docs', 'x.md'))]),
      roots(),
    );
    expect(response.boxes[0].changes[0].open).toEqual({ rootId: 'issue:PAN-1', path: 'src/b.ts' });
    expect(response.unmapped[0].open).toEqual({ rootId: 'project:p', path: 'docs/x.md' });
    expect(response.warnings).toEqual(['w']);
  });

  it('resolves a project target through a symlinked project directory and keeps states and counts', async () => {
    touch(join(project, 'src', 'c.ts'));
    const link = join(root, 'p-link');
    symlinkSync(project, link);
    const input = result([change('src/c.ts', SOURCES.commit, join(link, 'src', 'c.ts')), change('src/*.ts', SOURCES.planItem, null)]);
    const response = await attachOpenTargets(input, roots());
    expect(response.boxes[0].changes.map((c) => c.open)).toEqual([{ rootId: 'project:p', path: 'src/c.ts' }, null]);
    expect(response.boxes.map((box) => [box.boxId, box.state, box.counts])).toEqual(input.boxes.map((box) => [box.boxId, box.state, box.counts]));
  });
});
