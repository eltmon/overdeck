/**
 * PAN-6983 integration: three adopted members on branches that are not
 * `feature/<issue>`, merged on their forges outside Overdeck, close the issue
 * exactly once. The real path runs: the out-of-band sweep asks the merge
 * oracle (`verifyMergedBeforeLifecycle`), which proves every member PR merged
 * from its adopted branch (`verifyEveryMemberPr`), and the lifecycle's
 * closure step (`runSpanningClosure`) moves the tracker once. Only the forge
 * answers and the tracker are fixtures.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../helpers/overdeck-test-db.js';

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string; workspace?: { default_branch?: string } };

const state = vi.hoisted(() => ({
  projects: {} as Record<string, Project>,
  /** `owner/repo:branch` of every PR merged on its forge. */
  merged: new Set<string>(),
  lookups: [] as string[],
}));

vi.mock('../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => state.projects[key] ?? null,
  findProjectByPath: () => null,
  listProjectsSync: () => Object.entries(state.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(state.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));

vi.mock('../../../src/lib/forge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/forge.js')>();
  return {
    ...actual,
    getForgeAdapter: () => ({
      forge: 'github',
      findMergedArtifact: async (input: { sourceBranch: string; repository?: string; targetBranch?: string }) => {
        const key = `${input.repository}:${input.sourceBranch}`;
        state.lookups.push(key);
        if (!state.merged.has(key)) return null;
        const number = { 'acme/service': 11, 'acme/deploy': 22, 'acme/billing': 33 }[input.repository ?? ''] ?? 0;
        return {
          forge: 'github', created: false, url: `https://github.com/${input.repository}/pull/${number}`, id: String(number),
          headSha: 'c'.repeat(40), baseRefName: input.targetBranch, isCrossRepository: false,
        };
      },
    }),
  };
});

const { tickOutOfBandMerges, __resetOutOfBandMergeStateForTests } = await import('../../../src/lib/cloister/out-of-band-merge-sweep.js');
const { runSpanningClosure } = await import('../../../src/lib/cloister/member-closure.js');
const { issueMembersPath } = await import('../../../src/lib/workspace-manager/issue-members.js');
const { ensureMergeSetForIssue, upsertMergeSet, withRepoArtifactUrl } = await import('../../../src/lib/merge-set.js');

const BRANCHES = { service: 'SVC-42-add-login', deploy: 'deploy/svc-42', billing: 'billing-SVC-42-invoice' } as const;
const NUMBERS = { service: 11, deploy: 22, billing: 33 } as const;

let odb: OverdeckTestDb;
let root: string;

function writeAdoptedRecord(): void {
  mkdirSync(join(odb.home, 'issue-members'), { recursive: true });
  writeFileSync(issueMembersPath('SVC-42'), JSON.stringify({
    version: 1, issue: 'SVC-42', home: 'service',
    members: (Object.keys(BRANCHES) as Array<keyof typeof BRANCHES>).map((key) => ({
      key, repository: `github:acme/${key}`, defaultBranch: 'main', baseSha: 'b'.repeat(40), targetBranch: 'main', state: 'ready',
      branch: BRANCHES[key],
      adopted: { number: NUMBERS[key], url: `https://github.com/acme/${key}/pull/${NUMBERS[key]}`, headSha: 'c'.repeat(40), adoptedAt: '2026-12-21T00:00:00.000Z' },
    })),
  }));
}

beforeEach(() => {
  odb = setupOverdeckTestDb();
  root = mkdtempSync(join(tmpdir(), 'member-adopt-closure-'));
  state.projects = Object.fromEntries((Object.keys(BRANCHES) as Array<keyof typeof BRANCHES>).map((key) => [key, {
    name: key, path: join(root, key), issue_prefix: key === 'service' ? 'SVC' : key.slice(0, 3).toUpperCase(), github_repo: `acme/${key}`, workspace: { default_branch: 'main' },
  }]));
  for (const project of Object.values(state.projects)) mkdirSync(project.path, { recursive: true });
  state.merged.clear();
  state.lookups = [];
  __resetOutOfBandMergeStateForTests();
  odb.raw().prepare("INSERT OR IGNORE INTO issues (id, stage, updated_at) VALUES (?, 'open', ?)").run('SVC-42', Date.now());
  writeAdoptedRecord();
  let set = ensureMergeSetForIssue('SVC-42')!;
  for (const key of Object.keys(BRANCHES) as Array<keyof typeof BRANCHES>) {
    set = withRepoArtifactUrl(set, key, `https://github.com/acme/${key}/pull/${NUMBERS[key]}`, String(NUMBERS[key]));
  }
  upsertMergeSet(set);
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
});

describe('adopted members merged out of band (PAN-6983)', () => {
  it('close the issue exactly once, proven from each adopted branch', async () => {
    let trackerOpen = true;
    const transition = vi.fn(async () => { trackerOpen = false; });
    const closures: boolean[] = [];
    const tick = () => tickOutOfBandMerges({
      listWorkspaces: () => [{ issueId: 'SVC-42', kind: 'issue' }],
      isGitHubTracked: () => true,
      workspacePath: () => root,
      readJournal: () => [{ type: 'review.requested' } as never],
      hasOpenMember: async () => false,
      // The lifecycle's closure step, as postMergeLifecycle runs it.
      runLifecycle: async (issueId) => { closures.push(await runSpanningClosure(issueId, transition, async () => ({ open: trackerOpen }))); },
      log: () => {},
    });

    // A PR from feature/svc-42 does not stand in for an adopted member's PR.
    state.merged.add('acme/service:SVC-42-add-login');
    state.merged.add('acme/deploy:deploy/svc-42');
    state.merged.add('acme/billing:feature/svc-42');
    expect(await tick()).toEqual([]);
    expect(transition).not.toHaveBeenCalled();
    expect(state.lookups).toContain('acme/billing:billing-SVC-42-invoice');
    expect(state.lookups.some((lookup) => lookup.endsWith(':feature/svc-42'))).toBe(false);

    // The last one merges on its forge: the next tick closes the issue, once.
    state.merged.add('acme/billing:billing-SVC-42-invoice');
    const handed = await tick();
    expect(handed).toHaveLength(1);
    expect(handed[0]).toContain('SVC-42: merged outside Overdeck (Every member PR is merged (3 of 3)');
    await vi.waitFor(() => expect(closures).toEqual([true]));
    expect(transition).toHaveBeenCalledTimes(1);

    // Later ticks and a racing closure (a webhook for the same merge) never repeat it.
    expect(await tick()).toEqual([]);
    expect(await runSpanningClosure('SVC-42', transition, async () => ({ open: trackerOpen }))).toBe(false);
    expect(transition).toHaveBeenCalledTimes(1);
  });
});
