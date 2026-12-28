/**
 * PAN-7669 WI-1: council ids, facts, and the tree against real temporary git repositories.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { councilIdOfWorker } from '../../agents/worker/ids.js';
import type { WorkerListing } from '../../agents/worker/list.js';
import { parseIssueId } from '../../issue-id.js';
import type { ProjectConfig } from '../../projects.js';
import {
  councilWorkers,
  createTree,
  listCouncils,
  moveTree,
  newCouncilId,
  readBrief,
  readCouncil,
  readRounds,
  readStartFailure,
  removeTree,
  treeExists,
  workerIssueId,
  writeCouncil,
  writeRound,
  writeStartFailure,
  type CouncilFacts,
} from '../home.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Council Test', '-c', 'user.email=council@test.invalid', ...args], { cwd, encoding: 'utf-8' }).trim();
}

function commitFile(cwd: string, name: string, content: string): string {
  writeFileSync(join(cwd, name), content);
  git(cwd, 'add', name);
  git(cwd, 'commit', '-q', '-m', `write ${name}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** A repository at `path` with an origin whose `main` is one commit ahead of what the clone has fetched. */
function repository(path: string): { fetched: string; ahead: string } {
  const origin = join(root, 'origins', path.replaceAll('/', '_'));
  mkdirSync(origin, { recursive: true });
  git(origin, 'init', '-q', '-b', 'main');
  const fetched = commitFile(origin, 'a.txt', 'one\n');
  git(root, 'clone', '-q', origin, path);
  return { fetched, ahead: commitFile(origin, 'a.txt', 'two\n') };
}

let root: string;
let projectPath: string;
let previousHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'council-home-'));
  projectPath = join(root, 'project');
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = join(root, 'home');
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

function project(workspace?: Partial<NonNullable<ProjectConfig['workspace']>>) {
  const config = { name: 'Demo', path: projectPath, ...(workspace ? { workspace } : {}) } as ProjectConfig;
  return { key: 'demo', path: projectPath, config };
}

function facts(overrides: Partial<CouncilFacts> = {}): CouncilFacts {
  return {
    id: '20261227-0a1b', issueId: null, projectKey: 'overdeck', title: 'Which queue?', kind: 'question', score: false,
    parentId: null, tree: '/tree', commits: { '.': 'abc' }, briefSha256: 'x', createdAt: '2026-12-27T10:00:00.000Z',
    members: [
      { letter: 'A', model: 'm1', maker: 'One', harness: 'claude-code', reason: 'named' },
      { letter: 'B', model: 'm2', maker: 'Two', harness: 'codex', reason: 'named' },
    ],
    ...overrides,
  };
}

describe('council identity', () => {
  it('makes an id from the date and four hex digits', () => {
    expect(newCouncilId(new Date('2026-12-27T23:00:00Z'), () => 'beef')).toBe('20261227-beef');
    expect(newCouncilId()).toMatch(/^\d{8}-[0-9a-f]{4}$/);
  });

  it('gives a council without an issue an id that is no issue id', () => {
    expect(workerIssueId({ issueId: null, projectKey: 'overdeck' })).toBe('COUNCIL_OVERDECK');
    expect(workerIssueId({ issueId: null, projectKey: 'my-app-42' })).toBe('COUNCIL_MY_APP_42');
    expect(workerIssueId({ issueId: 'pan-7', projectKey: 'overdeck' })).toBe('PAN-7');
    for (const projectKey of ['overdeck', 'my-app-42', '42']) {
      expect(parseIssueId(workerIssueId({ issueId: null, projectKey }))).toBeNull();
    }
  });
});

describe('councilIdOfWorker', () => {
  it('reads the ledger id back from a worker of a council without an issue, and from no other worker', () => {
    for (const projectKey of ['overdeck', 'my-app-42']) {
      const issueId = workerIssueId({ issueId: null, projectKey });
      expect(councilIdOfWorker(`agent-${issueId.toLowerCase()}-worker-3`)).toBe(issueId);
    }
    expect(councilIdOfWorker('agent-pan-9-worker-1')).toBeNull();
  });
});

describe('council facts', () => {
  it('reads back what was written and refuses to write it twice', async () => {
    await writeCouncil(facts(), 'the exact prompt\n');
    await writeStartFailure('20261227-0a1b', 'B', 'no sign-in');
    await writeRound('20261227-0a1b', { n: 2, at: 'later', after: { A: 1 } });
    await writeRound('20261227-0a1b', { n: 1, at: 'now', after: { A: 0 } });

    expect(await readCouncil('20261227-0a1b')).toEqual(facts());
    expect(await readBrief('20261227-0a1b')).toBe('the exact prompt\n');
    expect(await readStartFailure('20261227-0a1b', 'A')).toBeNull();
    expect(await readStartFailure('20261227-0a1b', 'B')).toBe('no sign-in');
    expect((await readRounds('20261227-0a1b')).map((round) => round.n)).toEqual([1, 2]);
    await expect(writeCouncil(facts(), 'another')).rejects.toThrow(/EEXIST/);
  });

  it('lists councils newest first, and refuses an id that is a path', async () => {
    expect(await listCouncils()).toEqual([]);
    await writeCouncil(facts(), 'p');
    await writeCouncil(facts({ id: '20261228-0000', createdAt: '2026-12-28T10:00:00.000Z' }), 'p');
    expect((await listCouncils()).map((council) => council.id)).toEqual(['20261228-0000', '20261227-0a1b']);
    expect(await readCouncil('20261229-0000')).toBeNull();
    await expect(readCouncil('../agents')).rejects.toThrow(/not a council id/);
  });

  it('finds a member\'s worker by its name', async () => {
    const worker = (id: string, name: string) => ({ id, facts: { name }, latestReport: null }) as WorkerListing;
    const asked: string[] = [];
    const workers = await councilWorkers(facts(), async ({ issueId }) => {
      asked.push(issueId);
      return [worker('agent-council_overdeck-worker-1', 'council-20261226-ffff-A'), worker('agent-council_overdeck-worker-2', 'council-20261227-0a1b-A')];
    });
    expect(asked).toEqual(['COUNCIL_OVERDECK']);
    expect([...workers].map(([letter, { id }]) => [letter, id])).toEqual([['A', 'agent-council_overdeck-worker-2']]);
  });
});

describe('council tree', () => {
  it('reads the fetched target branch when the issue has no workspace', async () => {
    const { ahead } = repository(projectPath);
    const result = await createTree({ councilId: '20261227-0a1b', project: project(), issueId: 'DEM-1' });

    expect(result).toEqual({ tree: join(projectPath, 'workspaces', 'council-20261227-0a1b'), commits: { '.': ahead }, warnings: [] });
    expect(git(result.tree, 'rev-parse', 'HEAD')).toBe(ahead);
    expect(git(result.tree, 'branch', '--show-current')).toBe('');
  });

  it('reads the workspace HEAD and names the changes it leaves out', async () => {
    const { fetched } = repository(projectPath);
    const workspace = join(projectPath, 'workspaces', 'feature-dem-1');
    git(projectPath, 'worktree', 'add', '-q', '-b', 'feature/dem-1', workspace);
    const head = commitFile(workspace, 'b.txt', 'work\n');

    const clean = await createTree({ councilId: '20261227-0001', project: project(), issueId: 'DEM-1' });
    expect(clean).toMatchObject({ commits: { '.': head }, warnings: [] });

    writeFileSync(join(workspace, 'a.txt'), 'edited\n');
    writeFileSync(join(workspace, 'new.txt'), 'new\n');
    const dirty = await createTree({ councilId: '20261227-0002', project: project(), issueId: 'DEM-1' });
    expect(dirty.commits).toEqual({ '.': head });
    expect(dirty.warnings).toEqual([`The members read ${head}; 2 uncommitted changes in ${workspace} are not part of it.`]);

    const at = await createTree({ councilId: '20261227-0003', project: project(), issueId: 'DEM-1', at: fetched });
    expect(git(at.tree, 'rev-parse', 'HEAD')).toBe(fetched);
  });

  it('refuses an unknown --at and leaves no tree', async () => {
    repository(projectPath);
    await expect(createTree({ councilId: '20261227-0a1b', project: project(), issueId: null, at: 'nope' }))
      .rejects.toThrow(`Commit nope is not in ${projectPath}; fetch it first.`);
    expect(existsSync(join(projectPath, 'workspaces', 'council-20261227-0a1b'))).toBe(false);
  });

  it('gives a project with several repositories one worktree each', async () => {
    mkdirSync(projectPath);
    const api = repository(join(projectPath, 'services', 'api'));
    const web = repository(join(projectPath, 'web'));
    const several = project({ repos: [{ name: 'api', path: 'services/api' }, { name: 'fe', path: './web' }] });
    const workspace = join(projectPath, 'workspaces', 'feature-dem-1');
    git(join(projectPath, 'web'), 'worktree', 'add', '-q', '-b', 'feature/dem-1', join(workspace, 'fe'));

    const result = await createTree({ councilId: '20261227-0a1b', project: several, issueId: 'DEM-1' });
    expect(result.commits).toEqual({ 'services/api': api.ahead, web: web.fetched });
    expect(git(join(result.tree, 'services', 'api'), 'rev-parse', 'HEAD')).toBe(api.ahead);

    await expect(createTree({ councilId: '20261227-0002', project: several, issueId: null, at: api.ahead })).rejects.toThrow(/2 repositories/);
    expect(await removeTree(result)).toBeNull();
    expect(existsSync(result.tree)).toBe(false);
  });

  it('moves the tree to another commit, but not with changed files', async () => {
    const { fetched, ahead } = repository(projectPath);
    const council = await createTree({ councilId: '20261227-0001', project: project(), issueId: null, at: fetched });
    expect(await moveTree(council, 'origin/main').catch(String)).toBe(fetched);
    git(projectPath, 'fetch', '-q');
    expect(await moveTree(council, 'origin/main')).toBe(ahead);
    expect(git(council.tree, 'rev-parse', 'HEAD')).toBe(ahead);
    await expect(moveTree(council, 'nope')).rejects.toThrow(/nope is not in/);
    writeFileSync(join(council.tree, 'new.txt'), 'x');
    await expect(moveTree(council, fetched)).rejects.toThrow(/changed files/);
    expect(await treeExists(council)).toBe(true);
    expect(await treeExists({ ...council, tree: join(root, 'gone') })).toBe(false);
  });

  it('removes a clean tree and keeps one with changed files', async () => {
    repository(projectPath);
    const clean = await createTree({ councilId: '20261227-0001', project: project(), issueId: null });
    expect(await removeTree(clean)).toBeNull();
    expect(existsSync(clean.tree)).toBe(false);
    expect(await removeTree(clean)).toBeNull();

    const dirty = await createTree({ councilId: '20261227-0002', project: project(), issueId: null });
    writeFileSync(join(dirty.tree, 'a.txt'), 'edited\n');
    expect(await removeTree(dirty)).toContain(dirty.tree);
    expect(existsSync(join(dirty.tree, 'a.txt'))).toBe(true);
  });
});
