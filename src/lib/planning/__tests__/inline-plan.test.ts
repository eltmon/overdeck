/**
 * PAN-7326: when the small path starts, how large its plan may be without a
 * PRD, how its provisional spec is marked, and what its finalize must not commit.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({
  labels: [] as string[] | Error,
  labelReads: 0,
  members: false as boolean | Error,
  planHome: null as string | null,
  /** push_policy of the home project; an Error is a projects.yaml that cannot be read. */
  pushPolicy: undefined as unknown,
}));

vi.mock('../../cloister/auto-merge-eligibility.js', () => ({
  defaultGetIssueLabels: async () => {
    world.labelReads += 1;
    if (world.labels instanceof Error) throw world.labels;
    return world.labels;
  },
}));
vi.mock('../../deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: async () => false }));
vi.mock('../../projects/push-policy.js', () => ({
  issuePushPolicy: () => (world.pushPolicy === undefined || world.pushPolicy === 'agent' ? 'agent' : 'operator'),
}));
vi.mock('../../projects/stays-local.js', () => ({ issueStaysLocal: () => world.pushPolicy === 'never' }));
vi.mock('../../issue-project-path.js', () => ({
  issueProjectConfig: () => {
    if (world.pushPolicy instanceof Error) throw world.pushPolicy;
    return { name: 'demo', path: '/demo', push_policy: world.pushPolicy };
  },
}));
vi.mock('../../workspace-manager/issue-members.js', () => ({
  hasRegisteredMembers: () => {
    if (world.members instanceof Error) throw world.members;
    return world.members;
  },
}));
vi.mock('../../pan-dir/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../pan-dir/paths.js')>();
  return { ...actual, resolvePlanHome: (root: string) => world.planHome ?? actual.resolvePlanHome(root) };
});

import {
  decideInlinePlanning,
  gatherInlineFacts,
  INLINE_PLAN_TAG,
  inlineLimitExcess,
  inlinePlanPending,
  inlinePlanSize,
  stagedOutsidePan,
  withinInlineLimit,
  withoutInlineTag,
  type InlineFacts,
} from '../inline-plan.js';
import { writeSequenceMd } from '../../backlog/sequence-io.js';
import { SEQUENCE_VERSION, type SequenceNode } from '../../backlog/types.js';
import { synthesizeMinimalXBrief, writeAutoStartXBrief } from '../../xbrief/auto-synthesize.js';
import type { XBriefDocument } from '../../xbrief/types.js';

const FACTS: InlineFacts = {
  requested: false, size: 'XS', backlogPlanning: 'auto', labels: ['bug'],
  remote: false, swarmActive: false, deft: false, spansProjects: false, pushRefusal: null,
};
const ISSUE = { issueId: 'PAN-9', title: 'Fix the label', body: 'It is wrong.' };

let root: string;
let workspace: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'inline-plan-')));
  workspace = join(root, 'workspaces', 'feature-pan-9');
  mkdirSync(workspace, { recursive: true });
  Object.assign(world, { labels: [], labelReads: 0, members: false, planHome: null, pushPolicy: undefined });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function plan(scopes: string[][], cancelled: string[][] = []): XBriefDocument {
  const item = (files: string[], i: number, status: string) => ({ id: `i${i}`, title: `Item ${i}`, status, metadata: { files_scope: files } });
  return {
    xBRIEFInfo: { version: '0.8' },
    plan: { id: 'pan-9', title: 'T', status: 'draft', edges: [], items: [...scopes.map((s, i) => item(s, i, 'pending')), ...cancelled.map((s, i) => item(s, 90 + i, 'cancelled'))] },
  } as unknown as XBriefDocument;
}

describe('decideInlinePlanning', () => {
  it('uses the small path for an automatic start of an XS issue', () => {
    expect(decideInlinePlanning(FACTS)).toEqual({ use: true, reason: 'backlog size XS' });
  });

  it.each<[string, Partial<InlineFacts>, string]>([
    ['another size', { size: 'S' }, 'size is S'],
    ['an unlisted issue', { size: null, backlogPlanning: null }, 'no size'],
    ['planning skip', { backlogPlanning: 'skip' }, 'planning to skip'],
    ['planning interactive', { backlogPlanning: 'interactive' }, 'planning to interactive'],
  ])('uses a planner for an automatic start with %s, but not for an explicit one', (_name, change, reason) => {
    const decision = decideInlinePlanning({ ...FACTS, ...change });
    expect(decision).toMatchObject({ use: false, reason: expect.stringContaining(reason) });
    expect(decideInlinePlanning({ ...FACTS, ...change, requested: true }).use).toBe(true);
  });

  it.each<[Partial<InlineFacts>, string]>([
    [{ labels: ['bug', 'Security'] }, 'label "Security"'],
    [{ labels: null }, 'labels could not be read'],
    [{ remote: true }, 'remote machine'],
    [{ swarmActive: true }, 'swarm'],
    [{ deft: true }, 'Deft'],
    [{ spansProjects: true }, 'spans registered projects'],
    [{ pushRefusal: 'its project sets push_policy: operator' }, 'push_policy: operator'],
  ])('refuses %j for an automatic and an explicit start and names it', (change, reason) => {
    for (const requested of [false, true]) {
      expect(decideInlinePlanning({ ...FACTS, ...change, requested })).toMatchObject({ use: false, reason: expect.stringContaining(reason) });
    }
  });
});

describe('gatherInlineFacts', () => {
  const gather = (explicit: boolean) => gatherInlineFacts({ issueId: 'PAN-9', projectRoot: root, explicit, remote: false, swarmActive: false });

  it('reads no labels for an automatic start of an unlisted issue', async () => {
    expect(await gather(false)).toMatchObject({ size: null, labels: 'not-read' });
    expect(world.labelReads).toBe(0);
  });

  it('reads size and planning from the backlog, and labels only for an XS issue', async () => {
    const node = (issue: string, rank: number, change: Partial<SequenceNode>): SequenceNode => ({
      issue, rank, size: 'XS', importance: 'high', score: 50, condition: 'ok', dependsOn: [], zones: [], why: 'w', gate: 'auto', planning: 'auto', ...change,
    });
    writeSequenceMd(root, {
      version: SEQUENCE_VERSION, project: 'demo', generatedAt: '2026-12-24T00:00:00.000Z', model: 'm', pass: 'creation', openCount: 3, zones: [], edges: [],
      nodes: [node('PAN-9', 1, {}), node('PAN-10', 2, { size: 'S' }), node('PAN-11', 3, { planning: 'interactive' })],
    }, { operatorEdit: true });
    const facts = (issueId: string) => gatherInlineFacts({ issueId, projectRoot: root, explicit: false, remote: false, swarmActive: false });

    for (const id of ['PAN-10', 'PAN-11']) expect(decideInlinePlanning(await facts(id)).use).toBe(false);
    expect(world.labelReads).toBe(0);

    const xs = await facts('pan-9');
    expect(xs).toMatchObject({ size: 'XS', backlogPlanning: 'auto', labels: [] });
    expect(decideInlinePlanning(xs)).toEqual({ use: true, reason: 'backlog size XS' });
    expect(world.labelReads).toBe(1);
  });

  it('counts unreadable labels and an unreadable membership record against the small path', async () => {
    world.labels = new Error('rate limit');
    expect(await gather(true)).toMatchObject({ labels: null, spansProjects: false });
    world.members = new Error('incomplete');
    expect(await gather(true)).toMatchObject({ spansProjects: true });
  });
});

describe('the push policy (PAN-8059)', () => {
  const decide = async () => decideInlinePlanning(await gatherInlineFacts({
    issueId: 'PAN-9', projectRoot: root, explicit: true, remote: false, swarmActive: false,
  }));

  it.each(['agent', 'never', undefined])('allows the small path for %s', async (pushPolicy) => {
    world.pushPolicy = pushPolicy;
    expect(await decide()).toEqual({ use: true, reason: '--plan inline' });
  });

  it.each<[unknown, string]>([
    ['operator', 'its project sets push_policy: operator'],
    ['opertor', 'its project sets push_policy: opertor'],
    [false, 'its project sets push_policy: false'],
    [new Error('bad yaml'), 'its push policy could not be read'],
  ])('refuses it for %s and names the value in the file', async (pushPolicy, reason) => {
    world.pushPolicy = pushPolicy;
    expect(await decide()).toEqual({ use: false, reason });
  });

  it('allows an automatic start of an XS issue in a project that stays on this computer', () => {
    expect(decideInlinePlanning({ ...FACTS, pushRefusal: null })).toEqual({ use: true, reason: 'backlog size XS' });
  });
});

describe('the limit without a PRD', () => {
  it('allows 3 active items and 6 distinct files', () => {
    const doc = plan([['a.ts', 'b.ts', './a.ts'], ['c.ts', 'd.ts'], ['e.ts', 'f.ts', 'a.ts']], [['z.ts']]);
    expect(inlinePlanSize(doc)).toEqual({ items: 3, files: 6 });
    expect(withinInlineLimit(doc)).toBe(true);
  });

  it('refuses 4 items, or 7 files', () => {
    expect(withinInlineLimit(plan([['a.ts'], ['a.ts'], ['a.ts'], ['a.ts']]))).toBe(false);
    const seven = plan([['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts']]);
    expect(withinInlineLimit(seven)).toBe(false);
    expect(inlineLimitExcess(seven)).toContain('1 items and names 7 files; the small path allows 3 and 6');
  });

  it('refuses one glob, which can cover more than 6 files', () => {
    expect(inlineLimitExcess(plan([['src/lib/*']]))).toContain('"src/lib/*"');
    expect(withinInlineLimit(plan([['src/{a,b,c,d,e,f,g}.ts']]))).toBe(false);
  });
});

describe('the provisional spec', () => {
  it('carries the inline-plan tag only with the inline option', async () => {
    const written = await Effect.runPromise(writeAutoStartXBrief(workspace, ISSUE, { inline: true }));
    expect(JSON.parse(readFileSync(written.specPath, 'utf8')).plan.tags).toEqual(['auto-start', 'inline-plan']);
    expect(synthesizeMinimalXBrief(ISSUE).plan.tags).toEqual(['auto-start']);
  });

  it('is pending until another spec replaces it', async () => {
    const { specPath, document } = await Effect.runPromise(writeAutoStartXBrief(workspace, ISSUE, { inline: true }));
    expect(await inlinePlanPending(workspace)).toBe(true);
    const final = withoutInlineTag(document);
    expect(final.plan.tags).toEqual(['auto-start']);
    writeFileSync(specPath, JSON.stringify({ ...final, status: 'active' }));
    expect(await inlinePlanPending(workspace)).toBe(false);
  });

  it('is not pending without a spec, with an unreadable one, or when only the draft has the tag', async () => {
    expect(await inlinePlanPending(workspace)).toBe(false);
    mkdirSync(join(workspace, '.overdeck'), { recursive: true });
    writeFileSync(join(workspace, '.overdeck', 'spec.vbrief.json'), JSON.stringify(synthesizeMinimalXBrief(ISSUE, { inline: true })));
    expect(await inlinePlanPending(workspace)).toBe(false);
    mkdirSync(join(workspace, '.pan', 'specs'), { recursive: true });
    writeFileSync(join(workspace, '.pan', 'specs', '2026-12-24-PAN-9-fix.xbrief.json'), `{ "${INLINE_PLAN_TAG}"`);
    expect(await inlinePlanPending(workspace)).toBe(false);
  });
});

describe('stagedOutsidePan', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  const stage = (dir: string, path: string) => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), 'x');
    git(dir, 'add', '-f', path);
  };

  it('names a staged source file and ignores .pan/ and unstaged files', async () => {
    git(workspace, 'init', '-q');
    stage(workspace, '.pan/drafts/pan-9.md');
    writeFileSync(join(workspace, 'loose.ts'), 'x');
    expect(await stagedOutsidePan(workspace)).toEqual([]);
    stage(workspace, 'src/a b.ts');
    expect(await stagedOutsidePan(workspace)).toEqual(['src/a b.ts']);
  });

  it('finds a file staged in a nested plan home', async () => {
    const infra = join(workspace, 'infra');
    mkdirSync(infra);
    world.planHome = infra;
    git(workspace, 'init', '-q');
    git(infra, 'init', '-q');
    stage(infra, 'deploy.yaml');
    expect(await stagedOutsidePan(workspace)).toEqual(['infra/deploy.yaml']);
  });

  it('does not answer for the checkout around a workspace without .git, and throws when git fails', async () => {
    git(root, 'init', '-q');
    stage(root, 'outer.ts');
    expect(await stagedOutsidePan(workspace)).toEqual([]);
    mkdirSync(join(workspace, '.git'));
    writeFileSync(join(workspace, '.git', 'HEAD'), 'broken');
    git(workspace, 'init', '-q');
    writeFileSync(join(workspace, '.git', 'index'), 'broken');
    await expect(stagedOutsidePan(workspace)).rejects.toThrow();
  });
});
