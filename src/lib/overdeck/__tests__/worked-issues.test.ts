/** PAN-7562, PAN-7582: the issues a conversation worked on, by its signed commits, pull requests, workspaces and issue link. Real sqlite and a real clone. */
import { execFileSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';

const project = vi.hoisted(() => ({ path: '' }));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  getProjectSync: (key: string) => (key === 'app' ? { name: 'app', path: project.path } : null),
  findProjectByPath: () => null,
  resolveProjectFromIssueSync: (issueId: string) => (/^(?:PAN-\d+|(?:US|F)\d+)$/.test(issueId) ? { projectKey: 'app' } : null),
}));

import { listPullRequestLinksForConversations } from '../conversation-pull-requests.js';
import { createConversation, listConversations } from '../conversations.js';
import { recordMessageOrigin } from '../message-origins.js';
import { _resetWorkedIssuesForTests, readWorkedIssues } from '../worked-issues.js';
import { archiveWorkspace, createWorkspace, upsertProjectFromConfig } from '../../workspaces/writer.js';

const realNow = Date.now;
/** Yesterday, on a whole minute: git keeps seconds only. */
let base: number;
const at = (minutes: number): string => new Date(base + minutes * 60_000).toISOString();
let fixture: OverdeckTestDb;
let clone: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: clone, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function seed(name: string, options: { issueId?: string; lane?: string; ended?: boolean; created?: number } = {}): void {
  createConversation({ name, tmuxSession: name.startsWith('conv-') || name.startsWith('sequencer-') ? name : `conv-${name}`, cwd: '/w', issueId: options.issueId });
  fixture.raw().prepare('UPDATE conversations SET created_at = ?, project_key = ?, lane_role = ?, status = ? WHERE name = ?')
    .run(Date.parse(at(options.created ?? 0)), 'app', options.lane ?? null, options.ended ? 'ended' : 'active', name);
}

function link(name: string, number: number, headBranch: string, options: { source?: string; minutes?: number; dismissed?: boolean } = {}): void {
  fixture.raw().prepare(`INSERT INTO conversation_pull_requests (conversation_id, host, repository, number, url, source, linked_at, dismissed_at, snapshot_json)
    SELECT id, 'github.com', 'o/r', ?, 'u', ?, ?, ?, ? FROM conversations WHERE name = ?`)
    .run(number, options.source ?? 'agent', Date.parse(at(options.minutes ?? 1)), options.dismissed ? 1 : null, JSON.stringify({ headBranch }), name);
}

function commit(minutes: number, signer: string | null, ...args: string[]): void {
  vi.stubEnv('GIT_COMMITTER_DATE', at(minutes));
  git('commit', '-q', '--allow-empty', '-m', 'work', ...(signer ? ['-m', `Overdeck-Conversation: ${signer}`] : []), ...args);
}

/** The row that `pan workspace create` writes. */
function workspace(createdBy: string | undefined, minutes = 5): Promise<string> {
  upsertProjectFromConfig('app', { name: 'app', path: clone });
  return createWorkspace({
    projectId: 'app', kind: 'issue', name: 'feature-pan-1', path: join(clone, 'workspaces/feature-pan-1'),
    branchName: 'feature/pan-1', issueId: 'PAN-1', createdBy, createdAt: Date.parse(at(minutes)),
  });
}

async function read(name: string) {
  const rows = listConversations();
  const worked = await readWorkedIssues(rows, listPullRequestLinksForConversations(rows.map((row) => row.name)));
  return worked.get(name);
}

beforeEach(() => {
  base = Math.floor(realNow() / 60_000) * 60_000 - 24 * 60 * 60_000;
  fixture = setupOverdeckTestDb();
  _resetWorkedIssuesForTests();
  writeFileSync(join(fixture.home, 'gitconfig'), '[user]\n\tname = T\n\temail = t@overdeck.local\n[commit]\n\tgpgsign = false\n');
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(fixture.home, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  clone = fixture.home;
  git('init', '-q', '-b', 'main', 'clone');
  clone = join(fixture.home, 'clone');
  project.path = clone;
  commit(0, null);
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
}, 20_000); // Several git processes and a new database, on a busy machine.

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(fixture);
});

describe('readWorkedIssues', () => {
  it('puts an issue with a signed commit on a local, unpushed branch before the linked issue', async () => {
    seed('builder', { issueId: 'PAN-2' });
    git('switch', '-q', '-c', 'pan-1-next');
    commit(10, 'conv-builder');
    expect(await read('builder')).toEqual([
      { issueId: 'PAN-1', at: at(10), by: 'commits' },
      { issueId: 'PAN-2', at: at(0), by: 'issue' },
    ]);
  });

  it('reads a Rally id only behind feature/ or strike/ (PAN-6605)', async () => {
    seed('builder');
    git('switch', '-q', '-c', 'f5-key-handling');
    commit(10, 'conv-builder');
    expect(await read('builder')).toBeUndefined();
    git('switch', '-q', '-c', 'feature/us100-x');
    commit(20, 'conv-builder');
    expect(await read('builder')).toEqual([{ issueId: 'US100', at: at(20), by: 'commits' }]);
  });

  it('takes the newest signed commit below an unsigned merge at the tip', async () => {
    seed('builder');
    git('switch', '-q', '-c', 'feature/pan-1');
    commit(10, 'conv-builder');
    commit(20, 'conv-builder');
    git('switch', '-q', 'main');
    commit(25, null);
    git('switch', '-q', 'feature/pan-1');
    vi.stubEnv('GIT_COMMITTER_DATE', at(30));
    git('merge', '-q', '--no-ff', '-m', 'merge main', 'main');
    expect(await read('builder')).toEqual([{ issueId: 'PAN-1', at: at(20), by: 'commits' }]);
  });

  it('counts a commit that a branch without an issue also holds', async () => {
    seed('builder');
    git('switch', '-q', '-c', 'feature/pan-1');
    commit(10, 'conv-builder');
    git('branch', 'wip');
    commit(20, null);
    expect(await read('builder')).toEqual([{ issueId: 'PAN-1', at: at(10), by: 'commits' }]);
  });

  it('counts a commit for both issues of a stack, the base first', async () => {
    seed('builder');
    git('switch', '-q', '-c', 'feature/pan-1');
    commit(10, 'conv-builder');
    git('switch', '-q', '-c', 'feature/pan-2');
    commit(20, 'conv-other');
    expect(await read('builder')).toEqual([
      { issueId: 'PAN-1', at: at(10), by: 'commits' },
      { issueId: 'PAN-2', at: at(10), by: 'commits' },
    ]);
  });

  it('keeps the base of a stack first when origin still has its commits from before a rebase', async () => {
    seed('builder');
    git('switch', '-q', '-c', 'feature/pan-1');
    for (const minutes of [1, 2, 3]) commit(minutes, 'conv-builder');
    git('update-ref', 'refs/remotes/origin/feature/pan-1', 'HEAD');
    git('switch', '-q', '-C', 'feature/pan-1', 'main');
    for (const minutes of [11, 12, 13]) commit(minutes, 'conv-builder');
    git('switch', '-q', '-c', 'feature/pan-2');
    git('update-ref', 'refs/remotes/origin/feature/pan-2', 'HEAD');
    commit(20, 'conv-other');
    expect((await read('builder'))?.map(({ issueId, at: time }) => [issueId, time])).toEqual([['PAN-1', at(13)], ['PAN-2', at(13)]]);
  });

  it('reads a clone whose project path starts with ~', async () => {
    seed('builder');
    git('switch', '-q', '-c', 'feature/pan-1');
    commit(10, 'conv-builder');
    vi.stubEnv('HOME', fixture.home);
    project.path = '~/clone';
    expect(await read('builder')).toEqual([{ issueId: 'PAN-1', at: at(10), by: 'commits' }]);
  });

  it('puts the issue it went on to first, and joins the evidence of one issue', async () => {
    seed('builder', { issueId: 'PAN-1' });
    link('builder', 71, 'feature/pan-1', { minutes: 15 });
    git('switch', '-q', '-c', 'feature/pan-1');
    commit(10, 'conv-builder');
    git('switch', '-q', '-c', 'strike/pan-3', 'main');
    commit(20, 'conv-builder');
    expect(await read('builder')).toEqual([
      { issueId: 'PAN-3', at: at(20), by: 'commits' },
      { issueId: 'PAN-1', at: at(15), by: 'commits' },
    ]);
  });

  it('counts no Flywheel, no sequencer, no ended row, no branch link, no dismissed link and no unknown issue', async () => {
    seed('conv-flywheel', { issueId: 'PAN-1' });
    seed('sequencer-app', { issueId: 'PAN-1' });
    seed('ended', { issueId: 'PAN-1', ended: true });
    seed('visitor', { issueId: 'sequencer-app' });
    link('conv-flywheel', 71, 'feature/pan-1');
    link('visitor', 71, 'feature/pan-1', { source: 'branch' });
    link('visitor', 72, 'feature/pan-2', { dismissed: true });
    git('switch', '-q', '-c', 'fix-2');
    commit(10, 'conv-visitor');
    for (const name of ['conv-flywheel', 'sequencer-app', 'ended', 'visitor']) expect(await read(name)).toBeUndefined();
  });

  it('counts only the commits of a lane', async () => {
    seed('lane', { issueId: 'PAN-2', lane: 'builder' });
    link('lane', 71, 'feature/pan-3');
    git('switch', '-q', '-c', 'feature/pan-1');
    commit(10, 'conv-lane');
    expect(await read('lane')).toEqual([{ issueId: 'PAN-1', at: at(10), by: 'commits' }]);
  });

  it('names who made the workspace, before any commit', async () => {
    seed('builder', { issueId: 'PAN-2' });
    await workspace('conv-builder');
    const worked = [
      { issueId: 'PAN-1', at: at(5), by: 'workspace' },
      { issueId: 'PAN-2', at: at(0), by: 'issue' },
    ];
    expect(await read('builder')).toEqual(worked);
    writeFileSync(join(clone, 'draft.txt'), 'not committed');
    expect(await read('builder')).toEqual(worked);
  });

  it('calls it commits after the first commit, and a pull request before that', async () => {
    seed('builder');
    await workspace('conv-builder');
    link('builder', 71, 'feature/pan-1', { minutes: 8 });
    expect(await read('builder')).toEqual([{ issueId: 'PAN-1', at: at(8), by: 'pull-request' }]);
    git('switch', '-q', '-c', 'feature/pan-1');
    commit(10, 'conv-builder');
    expect(await read('builder')).toEqual([{ issueId: 'PAN-1', at: at(10), by: 'commits' }]);
  });

  it('names nobody for a message about the issue', async () => {
    seed('builder');
    seed('sender');
    recordMessageOrigin({ session: 'conv-builder', text: 'Please build PAN-1 now.', origin: 'agent', sender: 'conv-sender' });
    expect(await read('builder')).toBeUndefined();
    expect(await read('sender')).toBeUndefined();
  });

  it.each<[string, string, () => Promise<unknown>, { lane?: string }?]>([
    ['an archived workspace', 'builder', async () => archiveWorkspace(await workspace('conv-builder'))],
    ['a workspace without a creator', 'builder', () => workspace(undefined)],
    ['the workspace of another session', 'builder', () => workspace('conv-other')],
    ['a workspace older than 30 days', 'builder', () => workspace('conv-builder', -30 * 24 * 60)],
    ['a workspace that a lane made', 'lane', () => workspace('conv-lane'), { lane: 'builder' }],
    ['a workspace that the Flywheel made', 'conv-flywheel', () => workspace('conv-flywheel')],
  ])('counts nothing for %s', async (_case, name, make, options) => {
    seed(name, options);
    await make();
    expect(await read(name)).toBeUndefined();
  });

  it('still gives the pull request and the issue link when git cannot read the clone', async () => {
    project.path = join(fixture.home, 'gone');
    seed('builder', { issueId: 'PAN-2' });
    link('builder', 71, 'feature/pan-1-docs', { minutes: 5 });
    expect(await read('builder')).toEqual([
      { issueId: 'PAN-1', at: at(5), by: 'pull-request' },
      { issueId: 'PAN-2', at: at(0), by: 'issue' },
    ]);
  });

  it('starts no program for a second read while no branch moved, also without a target branch', async () => {
    seed('builder');
    git('switch', '-q', '-c', 'feature/pan-1');
    commit(10, 'conv-builder');
    // A ref store that changed just now is never trusted.
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 10_000);
    const started: unknown[] = [];
    const count = (message: unknown): void => { started.push(message); };
    subscribe('child_process', count);
    try {
      const first = await read('builder');
      expect(started.length).toBeGreaterThan(0);
      expect(started.length).toBeLessThanOrEqual(2);
      started.length = 0;
      expect(await read('builder')).toEqual(first);
      expect(started).toEqual([]);

      git('update-ref', '-d', 'refs/remotes/origin/main');
      expect(await read('builder')).toBeUndefined();
      started.length = 0;
      expect(await read('builder')).toBeUndefined();
      expect(started).toEqual([]);
    } finally {
      unsubscribe('child_process', count);
    }
  });
});
