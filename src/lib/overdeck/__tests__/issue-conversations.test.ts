/** PAN-7324: every conversation that worked on an issue, with the reason. Real sqlite, and a real clone with squash commits. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';

const repos = vi.hoisted(() => ({ list: [] as Array<{ repoPath: string; sourceBranch: string; targetBranch: string }> }));
vi.mock('../../project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../project-repos.js')>()),
  resolveProjectReposForIssue: () => repos.list,
}));

import { createConversation } from '../conversations.js';
import { _resetIssueConversationsForTests, listConversationsOnIssue } from '../issue-conversations.js';

let fixture: OverdeckTestDb;
let clone: string;
let created = 0;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const alive = async () => true;

function seed(name: string, options: { issueId?: string; archived?: boolean; lane?: string } = {}): void {
  createConversation({ name, tmuxSession: name.startsWith('agent-') ? name : `conv-${name}`, cwd: '/w', issueId: options.issueId });
  created += 1;
  fixture.raw().prepare('UPDATE conversations SET created_at = ?, archived_at = ?, lane_role = ? WHERE name = ?')
    .run(created, options.archived ? 9_000 : null, options.lane ?? null, name);
}

function link(name: string, number: number, headBranch: string, source = 'agent'): void {
  fixture.raw().prepare(`INSERT INTO conversation_pull_requests (conversation_id, host, repository, number, url, source, linked_at, snapshot_json)
    SELECT id, 'github.com', 'o/r', ?, 'u', ?, 1, ? FROM conversations WHERE name = ?`).run(number, source, JSON.stringify({ headBranch }), name);
}

/** What GitHub writes for a squash merge: the trailers are in the middle of the body. */
const squash = (...signers: string[]) => `${signers.map((signer) => `* a commit\n\n${signer}\n`).join('\n')}\n---------\n\nCo-authored-by: A <a@b.c>`;
let written = 0;
const commit = (subject: string, body: string, ...files: string[]) => {
  for (const file of files.length > 0 ? files : ['src/app.ts']) {
    mkdirSync(dirname(join(clone, file)), { recursive: true });
    writeFileSync(join(clone, file), `${written += 1}\n`);
  }
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', subject, '-m', body);
};
const work = async (issue: string) => (await listConversationsOnIssue(issue, alive)).map((row) => [row.name, row.issueWork.reasons, row.issueWork.pullRequests]);

beforeEach(() => {
  fixture = setupOverdeckTestDb();
  created = 0;
  _resetIssueConversationsForTests();
  writeFileSync(join(fixture.home, 'gitconfig'), '[user]\n\tname = T\n\temail = t@overdeck.local\n[commit]\n\tgpgsign = false\n');
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(fixture.home, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  git(fixture.home, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(fixture.home, 'init', '-q', '-b', 'main', 'clone');
  clone = join(fixture.home, 'clone');
  git(clone, 'remote', 'add', 'origin', join(fixture.home, 'origin.git'));
  git(clone, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(clone, 'push', '-q', '-u', 'origin', 'main');
  repos.list = [{ repoPath: clone, sourceBranch: 'feature/pan-1', targetBranch: 'main' }];
}, 20_000); // Eight git processes and a new database, on a busy machine.

afterEach(() => {
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(fixture);
});

describe('listConversationsOnIssue', () => {
  it('names the author of a merged issue that belongs to another issue, although it is archived', async () => {
    seed('author', { issueId: 'PAN-9', archived: true });
    seed('agent-pan-1-review', { issueId: 'PAN-1' });
    link('author', 71, 'feature/pan-1');
    link('author', 72, 'feature/pan-5-part-2');
    link('agent-pan-1-review', 71, 'feature/pan-1', 'branch');
    commit('fix: the tab (PAN-1) (#71)', squash('Overdeck-Conversation: conv-author'));
    git(clone, 'push', '-q', 'origin', 'main');

    const rows = await listConversationsOnIssue('pan-1', alive);
    expect(rows.map((row) => [row.name, row.sessionAlive, row.issueWork])).toEqual([
      ['agent-pan-1-review', true, { reasons: ['review'], pullRequests: [71], alsoWorkedOn: [] }],
      ['author', false, { reasons: ['commits', 'pull-request'], pullRequests: [71], alsoWorkedOn: ['PAN-9', 'PAN-5'] }],
    ]);
  });

  it('reads the commits of an open pull request and of a follow-up branch, but not of a longer issue number', async () => {
    for (const name of ['open', 'follow-up', 'other']) seed(name);
    for (const [branch, name] of [['feature/pan-1', 'open'], ['feature/pan-1-docs', 'follow-up'], ['feature/pan-11', 'other']]) {
      git(clone, 'switch', '-q', '-c', branch!, 'main');
      commit('change', `Overdeck-Conversation: conv-${name}`);
      git(clone, 'push', '-q', 'origin', branch!);
    }
    expect(await work('PAN-1')).toEqual([['follow-up', ['commits'], []], ['open', ['commits'], []]]);
  });

  it('takes a merged commit by its subject or its pull request number, not by a mention in its body', async () => {
    for (const name of ['by-number', 'mention', 'longer']) seed(name);
    seed('linker', { issueId: 'PAN-8' });
    link('linker', 80, 'feature/pan-1');
    commit('a title without the issue (#80)', squash('Overdeck-Conversation: conv-by-number'));
    commit('fix: another issue (PAN-2) (#81)', `See PAN-1.\n\n${squash('Overdeck-Conversation: conv-mention')}`);
    commit('fix: a longer number (PAN-12) (#82)', squash('Overdeck-Conversation: conv-longer'));
    git(clone, 'push', '-q', 'origin', 'main');
    expect(await work('PAN-1')).toEqual([['linker', ['pull-request'], [80]], ['by-number', ['commits'], []]]);
  });

  it('does not count a commit of planning files alone as work on the issue it names', async () => {
    seed('agent-pan-1', { issueId: 'PAN-1' });
    seed('agent-pan-1-review', { issueId: 'PAN-1' });
    seed('conv-flywheel');
    commit('chore(orders): add PAN-1 to intake', 'Overdeck-Conversation: conv-flywheel', '.pan/orders/intake.json', '.overdeck/memory/a.md');
    commit('PAN-1: the tab (#71)', squash('Overdeck-Agent: agent-pan-1'), 'src/app.ts', '.pan/specs/pan-1.xbrief.json');
    git(clone, 'push', '-q', 'origin', 'main');

    expect(await work('PAN-1')).toEqual([['agent-pan-1-review', ['review'], []], ['agent-pan-1', ['issue', 'commits'], []]]);
  });

  it('does not count planning commits inside a merged pull request', async () => {
    seed('agent-pan-1', { issueId: 'PAN-1' });
    seed('conv-flywheel');
    seed('sequencer-overdeck');
    commit('PAN-1: the tab (#71)', [
      '* chore(orders): add PAN-1 to intake\n\nOverdeck-Conversation: conv-flywheel\n',
      '* chore(workspace): backlog sequence\n\nOverdeck-Agent: sequencer-overdeck\n',
      '* fix: the tab\n\nOverdeck-Agent: agent-pan-1\n',
    ].join('\n'));
    git(clone, 'push', '-q', 'origin', 'main');

    expect(await work('PAN-1')).toEqual([['agent-pan-1', ['issue', 'commits'], []]]);
  });

  it('counts a plan commit on the branch of the issue', async () => {
    seed('author');
    git(clone, 'switch', '-q', '-c', 'feature/pan-1');
    commit('chore(workspace): plan', 'Overdeck-Conversation: conv-author', '.pan/specs/pan-1.xbrief.json');
    git(clone, 'push', '-q', 'origin', 'feature/pan-1');

    expect(await work('PAN-1')).toEqual([['author', ['commits'], []]]);
  });

  it('leaves out lanes that wrote nothing, a branch link alone, and the Flywheel, which gets every pull request', async () => {
    seed('lane', { issueId: 'PAN-1', lane: 'builder' });
    seed('visitor');
    seed('conv-flywheel');
    link('visitor', 71, 'feature/pan-1', 'branch');
    link('conv-flywheel', 71, 'feature/pan-1');
    seed('linked', { issueId: 'pan-1' });
    expect(await work('PAN-1')).toEqual([['linked', ['issue'], []]]);
  });

  it('still answers from the database when git cannot read the clone', async () => {
    repos.list = [{ repoPath: join(fixture.home, 'gone'), sourceBranch: 'feature/pan-1', targetBranch: 'main' }];
    seed('linked', { issueId: 'PAN-1' });
    expect(await work('PAN-1')).toEqual([['linked', ['issue'], []]]);
    expect(await work('PAN-3')).toEqual([]);
  });
});
