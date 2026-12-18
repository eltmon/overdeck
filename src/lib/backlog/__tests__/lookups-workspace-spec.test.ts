/**
 * PAN-5928: `isPlanned` falls back to an in-flight issue's own workspace when the
 * main checkout's specs directory doesn't have it yet — finalize commits the spec
 * on the feature branch, inside `workspaces/feature-<id>/`, before it merges.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../projects.js')>();
  return { ...actual, findProjectByPath: (path: string) => findProject(path) };
});

type ProjectConfig = import('../../projects.js').ProjectConfig;

let findProject: (path: string) => ProjectConfig | null = () => null;

const { buildClassifyLookups } = await import('../lookups.js');
const { classifyIssue, isAutoPickable, selectNeedsPlanning } = await import('../pickup.js');
import type { SequenceNode } from '../types.js';

function node(partial: Partial<SequenceNode> & { issue: string; rank: number }): SequenceNode {
  return {
    size: 'M', importance: 'medium', score: 50, condition: 'ok', dependsOn: [],
    why: '', gate: 'auto', planning: 'auto', ...partial,
  } as SequenceNode;
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  findProject = () => null;
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'pan-5928-lookups-'));
  roots.push(root);
  return root;
}

describe('buildClassifyLookups isPlanned workspace fallback (PAN-5928)', () => {
  it('reads a monorepo workspace-only spec, case-insensitively', async () => {
    const root = tempRoot();
    mkdirSync(join(root, 'workspaces', 'feature-pan-7', '.pan', 'specs'), { recursive: true });
    writeFileSync(
      join(root, 'workspaces', 'feature-pan-7', '.pan', 'specs', '2026-12-03-PAN-7-x.xbrief.json'),
      '{}',
    );

    const lk = await buildClassifyLookups(root, { labels: () => [] });

    expect(lk.isPlanned('PAN-7')).toBe(true);
    expect(lk.isPlanned('pan-7')).toBe(true);
  });

  it('resolves a polyrepo workspace spec through its pan_records.repo sub-repo', async () => {
    const root = tempRoot();
    findProject = () => ({
      name: 'Mind Your Now',
      path: root,
      pan_records: { repo: 'infra' },
      workspace: { repos: [{ name: 'infra', path: 'infra' }] },
    } as ProjectConfig);
    mkdirSync(join(root, 'workspaces', 'feature-min-1', 'infra', '.pan', 'specs'), { recursive: true });
    writeFileSync(
      join(root, 'workspaces', 'feature-min-1', 'infra', '.pan', 'specs', '2026-12-03-MIN-1-x.xbrief.json'),
      '{}',
    );

    const lk = await buildClassifyLookups(root, { labels: () => [] });

    expect(lk.isPlanned('MIN-1')).toBe(true);
  });

  it('returns false for a workspace with no spec, and for no workspace at all', async () => {
    const root = tempRoot();
    mkdirSync(join(root, 'workspaces', 'feature-pan-8', '.overdeck'), { recursive: true });

    const lk = await buildClassifyLookups(root, { labels: () => [] });

    expect(lk.isPlanned('PAN-8')).toBe(false);
    expect(lk.isPlanned('PAN-9')).toBe(false);
  });

  it('rejects a stray .tmp or .txt file in the workspace specs dir (FR-3)', async () => {
    const root = tempRoot();
    const specsDir = join(root, 'workspaces', 'feature-pan-10', '.pan', 'specs');
    mkdirSync(specsDir, { recursive: true });
    writeFileSync(join(specsDir, '2026-12-03-PAN-10-plan.xbrief.json.tmp'), '{}');
    writeFileSync(join(specsDir, '2026-12-03-PAN-10-notes.txt'), 'notes');

    const lk = await buildClassifyLookups(root, { labels: () => [] });

    expect(lk.isPlanned('PAN-10')).toBe(false);
  });

  it('keeps a workspace-only-planned issue out of needs-planning and auto-pickup (still in-pipeline)', async () => {
    const root = tempRoot();
    mkdirSync(join(root, 'workspaces', 'feature-pan-7', '.pan', 'specs'), { recursive: true });
    writeFileSync(
      join(root, 'workspaces', 'feature-pan-7', '.pan', 'specs', '2026-12-03-PAN-7-x.xbrief.json'),
      '{}',
    );

    const lk = await buildClassifyLookups(root, { labels: () => ['ready'] });
    const n = node({ issue: 'PAN-7', rank: 1 });
    const state = classifyIssue(n, lk);

    expect(state.planned).toBe(true);
    expect(state.inPipeline).toBe(true);
    expect(isAutoPickable(state, true)).toBe(false);
    expect(selectNeedsPlanning([n], lk)).toEqual([]);
  });

  it('reads workspace specs only for the candidate issues when given (PAN-6440)', async () => {
    const root = tempRoot();
    for (const id of ['pan-1', 'pan-2']) {
      mkdirSync(join(root, 'workspaces', `feature-${id}`, '.pan', 'specs'), { recursive: true });
      writeFileSync(
        join(root, 'workspaces', `feature-${id}`, '.pan', 'specs', `2026-12-03-${id.toUpperCase()}-x.xbrief.json`),
        '{}',
      );
    }

    const scoped = await buildClassifyLookups(root, { labels: () => [], candidateIssues: ['PAN-1'] });
    expect(scoped.isPlanned('PAN-1')).toBe(true);
    expect(scoped.isPlanned('PAN-2')).toBe(false);

    const all = await buildClassifyLookups(root, { labels: () => [] });
    expect(all.isPlanned('PAN-1')).toBe(true);
    expect(all.isPlanned('PAN-2')).toBe(true);
  });

  it('answers isInPipeline from the workspaces listing (PAN-6440)', async () => {
    const root = tempRoot();
    mkdirSync(join(root, 'workspaces', 'feature-pan-1'), { recursive: true });
    const lk = await buildClassifyLookups(root, { labels: () => [] });
    expect(lk.isInPipeline('PAN-1')).toBe(true);
    expect(lk.isInPipeline('PAN-2')).toBe(false);
  });
});
