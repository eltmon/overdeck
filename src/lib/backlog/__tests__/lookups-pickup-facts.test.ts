/**
 * PAN-6395 WI-6: `buildClassifyLookups` supplies the pickup facts — isClosed,
 * hasLanded, isWorkStarted, planFilesScope and workspaceIssues.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../projects.js')>();
  return { ...actual, findProjectByPath: () => null };
});

const { buildClassifyLookups } = await import('../lookups.js');

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function spec(items: Array<{ status?: string; files_scope?: string[] }>): string {
  return JSON.stringify({
    plan: { items: items.map((item, i) => ({ id: `i${i}`, status: item.status ?? 'pending', metadata: item.files_scope ? { files_scope: item.files_scope } : {} })) },
  });
}

function writeSpec(dir: string, file: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), body);
}

interface Setup {
  workspaces?: string[];
  agents?: string[];
}

function setup({ workspaces = [], agents = [] }: Setup = {}): { root: string; agentsDir: string } {
  const root = tempDir('pan-6395-root-');
  const agentsDir = tempDir('pan-6395-agents-');
  for (const id of workspaces) mkdirSync(join(root, 'workspaces', `feature-${id}`), { recursive: true });
  for (const name of agents) mkdirSync(join(agentsDir, name), { recursive: true });
  return { root, agentsDir };
}

const noPullRequests = () => ({ merged: new Set<string>(), open: new Set<string>() });

describe('buildClassifyLookups pickup facts (PAN-6395)', () => {
  it('reads isClosed from the injected tracker state for node issues only', async () => {
    const { root, agentsDir } = setup();
    const issueStates = vi.fn((ids: readonly string[]) => new Map(ids.map((id) => [id, { issue: id, open: id !== 'PAN-1', parked: false }])));
    const lk = await buildClassifyLookups(root, { labels: () => [], nodeIssues: ['PAN-1'], issueStates, agentsDir, pullRequestIds: noPullRequests });
    expect(lk.isClosed!('PAN-1')).toBe(true);
    expect(lk.isClosed!('PAN-9')).toBe(false);
    expect(issueStates).toHaveBeenCalledTimes(1);
  });

  it('counts a merged PR or a closed issue as landed', async () => {
    const { root, agentsDir } = setup();
    const lk = await buildClassifyLookups(root, {
      labels: () => [], nodeIssues: ['PAN-2', 'PAN-4'], agentsDir,
      issueStates: (ids) => new Map(ids.map((id) => [id, { issue: id, open: id !== 'PAN-4', parked: false }])),
      pullRequestIds: () => ({ merged: new Set(['PAN-2']), open: new Set() }),
    });
    expect(lk.hasLanded!('PAN-2')).toBe(true);
    expect(lk.isClosed!('PAN-2')).toBe(false);
    expect(lk.hasLanded!('PAN-4')).toBe(true);
  });

  it('reads the landings of the blockers once, for any case of the id (PAN-8314)', async () => {
    const { root, agentsDir } = setup();
    const blockerLandings = vi.fn(async () => new Map([['PAN-1', { state: 'landed' as const }]]));
    const lk = await buildClassifyLookups(root, { labels: () => [], agentsDir, pullRequestIds: noPullRequests, blockerIssues: ['PAN-1', 'PAN-2'], blockerLandings });
    expect(blockerLandings.mock.calls).toEqual([[['PAN-1', 'PAN-2']]]);
    expect([lk.landingOf!('pan-1'), lk.landingOf!('PAN-2')]).toEqual([{ state: 'landed' }, null]);
  });

  it('counts work started only with a workspace and a work agent or an open PR', async () => {
    const planningOnly = setup({ workspaces: ['pan-3'], agents: ['planning-pan-3'] });
    const lkPlanning = await buildClassifyLookups(planningOnly.root, { labels: () => [], agentsDir: planningOnly.agentsDir, pullRequestIds: noPullRequests });
    expect(lkPlanning.isInPipeline('PAN-3')).toBe(true);
    expect(lkPlanning.isWorkStarted!('PAN-3')).toBe(false);

    const withAgent = setup({ workspaces: ['pan-3'], agents: ['agent-pan-3'] });
    const lkAgent = await buildClassifyLookups(withAgent.root, { labels: () => [], agentsDir: withAgent.agentsDir, pullRequestIds: noPullRequests });
    expect(lkAgent.isWorkStarted!('PAN-3')).toBe(true);

    const withPr = setup({ workspaces: ['pan-3'] });
    const lkPr = await buildClassifyLookups(withPr.root, {
      labels: () => [], agentsDir: withPr.agentsDir, pullRequestIds: () => ({ merged: new Set(), open: new Set(['PAN-3']) }),
    });
    expect(lkPr.isWorkStarted!('PAN-3')).toBe(true);

    const noWorkspace = setup({ agents: ['agent-pan-3'] });
    const lkNoWorkspace = await buildClassifyLookups(noWorkspace.root, { labels: () => [], agentsDir: noWorkspace.agentsDir, pullRequestIds: noPullRequests });
    expect(lkNoWorkspace.isWorkStarted!('PAN-3')).toBe(false);
  });

  it('reads complete and partial plan scopes and ignores cancelled items', async () => {
    const { root, agentsDir } = setup();
    const specs = join(root, '.pan', 'specs');
    writeSpec(specs, '2026-12-01-PAN-5-a.xbrief.json', spec([{ files_scope: ['src/a/**'] }, { status: 'cancelled' }]));
    writeSpec(specs, '2026-12-01-PAN-6-b.xbrief.json', spec([{ files_scope: ['src/b/**'] }, {}]));
    const lk = await buildClassifyLookups(root, { labels: () => [], nodeIssues: ['PAN-5', 'PAN-6'], agentsDir, pullRequestIds: noPullRequests, issueStates: () => new Map() });
    expect(lk.planFilesScope!('PAN-5')).toEqual({ paths: ['src/a/**'], complete: true });
    expect(lk.planFilesScope!('PAN-6')).toEqual({ paths: ['src/b/**'], complete: false });
  });

  it('prefers the workspace spec, takes the newest main spec, and answers null outside the nodes', async () => {
    const { root, agentsDir } = setup({ workspaces: ['pan-7'] });
    const specs = join(root, '.pan', 'specs');
    writeSpec(specs, '2026-12-01-PAN-7-main.xbrief.json', spec([{ files_scope: ['main/**'] }]));
    writeSpec(join(root, 'workspaces', 'feature-pan-7', '.pan', 'specs'), '2026-12-02-PAN-7-ws.xbrief.json', spec([{ files_scope: ['workspace/**'] }]));
    writeSpec(specs, '2026-12-01-PAN-8-old.xbrief.json', spec([{ files_scope: ['old/**'] }]));
    writeSpec(specs, '2026-12-05-PAN-8-new.xbrief.json', spec([{ files_scope: ['new/**'] }]));
    writeSpec(specs, '2026-12-01-PAN-9-x.xbrief.json', spec([{ files_scope: ['x/**'] }]));
    const lk = await buildClassifyLookups(root, { labels: () => [], nodeIssues: ['PAN-7', 'PAN-8'], agentsDir, pullRequestIds: noPullRequests, issueStates: () => new Map() });
    expect(lk.planFilesScope!('PAN-7')?.paths).toEqual(['workspace/**']);
    expect(lk.planFilesScope!('PAN-8')?.paths).toEqual(['new/**']);
    expect(lk.planFilesScope!('PAN-9')).toBeNull();
  });

  it('reads closed facts for workspaces outside the sequence', async () => {
    const { root, agentsDir } = setup({ workspaces: ['pan-4'], agents: ['agent-pan-4'] });
    const lk = await buildClassifyLookups(root, {
      labels: () => [], nodeIssues: ['PAN-1'], agentsDir, pullRequestIds: () => null,
      issueStates: (ids) => new Map(ids.map((id) => [id, { issue: id, open: id !== 'PAN-4', parked: false }])),
    });
    expect(lk.isClosed!('PAN-4')).toBe(true);
    expect(lk.hasLanded!('PAN-4')).toBe(true);
  });

  it('lists every feature workspace as an upper-case issue id', async () => {
    const { root, agentsDir } = setup({ workspaces: ['pan-1'] });
    const lk = await buildClassifyLookups(root, { labels: () => [], agentsDir, pullRequestIds: noPullRequests });
    expect(lk.workspaceIssues).toEqual(['PAN-1']);
  });
});
