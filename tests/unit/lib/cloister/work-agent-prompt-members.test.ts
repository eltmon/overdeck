/**
 * PAN-6944 work-prompt-members: a spanning issue's work prompt names each
 * member worktree and each task's checkout; an ordinary issue's prompt is
 * unchanged.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedProjectRepo } from '../../../../src/lib/project-repos.js';
import type { XBriefDocument, XBriefItem } from '../../../../src/lib/xbrief/types.js';

const mocks = vi.hoisted(() => ({
  hasRegisteredMembers: vi.fn(),
  resolveProjectReposForIssue: vi.fn(),
  readWorkspacePlan: vi.fn(),
  actualHasRegisteredMembers: undefined as undefined | ((issueId: string) => boolean),
  pushPolicy: 'agent' as 'agent' | 'operator',
}));

// PAN-7128: ordinary unless a test sets push_policy: operator.
vi.mock('../../../../src/lib/projects/push-policy.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/projects/push-policy.js')>(),
  issuePushPolicy: () => mocks.pushPolicy,
}));

vi.mock('../../../../src/lib/workspace-manager/issue-members.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/workspace-manager/issue-members.js')>();
  mocks.actualHasRegisteredMembers = actual.hasRegisteredMembers;
  return { ...actual, hasRegisteredMembers: mocks.hasRegisteredMembers };
});

vi.mock('../../../../src/lib/project-repos.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/project-repos.js')>(),
  resolveProjectReposForIssue: mocks.resolveProjectReposForIssue,
}));

vi.mock('../../../../src/lib/xbrief/io.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/xbrief/io.js')>(),
  readWorkspacePlan: mocks.readWorkspacePlan,
}));

vi.mock('../../../../src/lib/deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: vi.fn(async () => false) }));
vi.mock('../../../../src/lib/config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/config.js')>(),
  loadConfigSync: vi.fn(() => ({ trackers: undefined })),
}));
vi.mock('../../../../src/lib/projects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/projects.js')>(),
  findProjectByPath: vi.fn(() => null),
}));
vi.mock('../../../../src/lib/issue-project-path.js', () => ({ issueProjectConfig: () => null }));

import { buildWorkAgentPrompt } from '../../../../src/lib/cloister/work-agent-prompt.js';
import { createActiveSlice } from '../../../../src/lib/xbrief/dag.js';

let root = '';
let homeWs = '';

function item(id: string, repo?: string): XBriefItem {
  return { id, title: `Item ${id}`, status: 'pending', ...(repo ? { repo } : {}) } as XBriefItem;
}

function plan(issueId: string, items: XBriefItem[]): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8' },
    plan: { id: issueId, title: 'Spanning plan', status: 'active', items, edges: [] },
  } as unknown as XBriefDocument;
}

function memberRepo(key: string, mergeOrder: number, targetBranch: string): ResolvedProjectRepo {
  return {
    projectKey: key,
    projectPath: join(root, 'registry', key),
    repoKey: key,
    repoPath: join(root, 'registry', key),
    forge: 'github',
    sourceBranch: 'feature/svc-42',
    targetBranch,
    mergeOrder,
    required: true,
    layout: 'members',
    repository: `org/${key}`,
  };
}

async function prompt(issueId: string): Promise<string> {
  return buildWorkAgentPrompt({ issueId, env: 'LOCAL', workspacePath: homeWs, projectRoot: join(root, 'registry', 'home') });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'overdeck-work-prompt-members-'));
  homeWs = join(root, 'registry', 'home', 'workspaces', 'feature-svc-42');
  mkdirSync(homeWs, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe('work prompt for an issue that spans registered projects', () => {
  beforeEach(() => {
    mocks.hasRegisteredMembers.mockImplementation((id: string) => id === 'SVC-42');
    mocks.resolveProjectReposForIssue.mockReturnValue([
      memberRepo('home', 0, 'main'),
      memberRepo('service', 1, 'develop'),
      memberRepo('deploy', 2, 'main'),
    ]);
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(plan('SVC-42', [item('home-change'), item('deploy-change', 'deploy')])));
  });

  it('work-prompt-members.ac1: lists both member keys with their worktree paths and branches', async () => {
    const text = await prompt('SVC-42');
    const members = join(root, 'registry', 'home', 'workspaces', '.members');

    expect(text).toContain('## Member Projects (Spanning Issue)');
    expect(text).toContain(`| \`home\` (home) | \`${homeWs}\` | \`feature/svc-42\` | \`main\` |`);
    expect(text).toContain(`| \`service\` | \`${join(members, 'service', 'feature-svc-42')}\` | \`feature/svc-42\` | \`develop\` |`);
    expect(text).toContain(`| \`deploy\` | \`${join(members, 'deploy', 'feature-svc-42')}\` | \`feature/svc-42\` | \`main\` |`);
    expect(text).toContain('Task state stays in the home');
    expect(text).toContain('Commit the changes for an item in the worktree of the repo the item is assigned to');
    expect(text).toContain('Push each member branch');
  });

  it('work-prompt-members.ac2: prints the deploy worktree next to the item assigned to deploy', async () => {
    const text = await prompt('SVC-42');
    const deployDir = join(root, 'registry', 'home', 'workspaces', '.members', 'deploy', 'feature-svc-42');

    expect(text).toContain('## Task Checkouts');
    expect(text).toContain(`- \`deploy-change\` (Item deploy-change) → \`${deployDir}\` (deploy)`);
    expect(text).toContain(`- \`home-change\` (Item home-change) → \`${homeWs}\` (home, home)`);
  });

  it('says not to push any member branch for an operator-push spanning issue (PAN-7128 review finding 5)', async () => {
    mocks.pushPolicy = 'operator';
    try {
      const text = await prompt('SVC-42');
      expect(text).toContain('Do NOT push any member branch');
      expect(text).not.toContain('Push each member branch');
      expect(text).not.toContain('Immediately run `pan task push');
      expect(text).not.toMatch(/run `git push`/);
    } finally {
      mocks.pushPolicy = 'agent';
    }
  });

  it('flags an item whose repo is not a member of the issue', async () => {
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(plan('SVC-42', [item('stray', 'elsewhere')])));

    expect(await prompt('SVC-42')).toContain('- `stray` (Item stray) → repo `elsewhere` is not a member of this issue; stop and report it');
  });
});

describe('work prompt for an ordinary issue', () => {
  const doc = plan('ORD-7', [item('one'), item('two')]);

  beforeEach(() => {
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(doc));
    mocks.hasRegisteredMembers.mockImplementation(mocks.actualHasRegisteredMembers!);
  });

  it('work-prompt-members.ac3: matches the output before this change', async () => {
    // The real membership test: the test OVERDECK_HOME holds no record for ORD-7.
    const text = await prompt('ORD-7');

    expect(mocks.hasRegisteredMembers).toHaveBeenCalledWith('ORD-7');
    expect(mocks.resolveProjectReposForIssue).not.toHaveBeenCalled();
    expect(text).not.toContain('Member Projects');
    expect(text).not.toContain('Task Checkouts');
    expect(text).not.toContain('.members');

    // The slice section is exactly the pre-change block: header, slice, footer.
    const slice = createActiveSlice(doc, { issueId: 'ORD-7', itemId: 'one', currentItemIds: ['one'], synthesisOutputs: undefined });
    expect(text).toContain([
      '## Active xBRIEF Slice (Canonical Task Graph)',
      '',
      slice.prompt,
      '',
      '_The merged xBRIEF is the canonical task authority._',
    ].join('\n'));

    mocks.hasRegisteredMembers.mockReturnValue(false);
    expect(await prompt('ORD-7')).toBe(text);
  });
});
