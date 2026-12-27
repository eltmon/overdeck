import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workflowFilesRefused } from '../workflow-merge-check.js';

const run = promisify(execFile);
const CI = '.github/workflows/ci.yml';
const RELEASE = '.github/workflows/release.yml';
const lines = (changed: Record<number, string> = {}) => Array.from({ length: 20 }, (_, i) => changed[i] ?? `line ${i}`).join('\n') + '\n';

/** A real repository whose `origin` is another one: `main` moves there after the branch began. */
describe('workflow files before a merge (PAN-7580)', () => {
  let root: string;
  const ran: string[][] = [];
  const gitIn = (dir: string) => async (...args: string[]) => (await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: join(root, dir), encoding: 'utf-8' })).stdout;
  const git = async (args: string[]) => { ran.push(args); return gitIn('work')(...args); };
  const commit = async (dir: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, dir, path)), { recursive: true });
      writeFileSync(join(root, dir, path), text);
    }
    await gitIn(dir)('add', '-A');
    await gitIn(dir)('commit', '-qm', 'change');
  };
  const permissions = vi.fn(async (): Promise<Record<string, string> | null> => ({ contents: 'write' }));
  const log = vi.fn();
  const check = async () => {
    ran.length = 0;
    return workflowFilesRefused({ owner: 'o', repo: 'r', head: (await gitIn('work')('rev-parse', 'HEAD')).trim(), targetBranch: 'main', git, permissions, log });
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'pan-workflow-check-'));
    mkdirSync(join(root, 'origin'));
    await gitIn('origin')('init', '-q', '-b', 'main');
    await commit('origin', { [CI]: lines(), [RELEASE]: lines(), 'src/a.ts': lines() });
    await run('git', ['clone', '-q', join(root, 'origin'), join(root, 'work')]);
    await gitIn('work')('checkout', '-q', '-b', 'feature/x');
    permissions.mockClear().mockResolvedValue({ contents: 'write' });
    log.mockClear();
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('names the file that both sides changed', async () => {
    await commit('work', { [CI]: lines({ 1: 'branch' }) });
    await commit('origin', { [CI]: lines({ 18: 'main' }) });
    expect(await check()).toEqual(['ci.yml']);
    expect(permissions).toHaveBeenCalledOnce();
  });

  it.each([
    ['only the branch changed it', { [CI]: lines({ 1: 'branch' }) }, { 'src/a.ts': lines({ 1: 'main' }) }],
    ['both made the same change', { [CI]: lines({ 1: 'same' }) }, { [CI]: lines({ 1: 'same' }) }],
    ['each changed another file', { [CI]: lines({ 1: 'branch' }) }, { [RELEASE]: lines({ 1: 'main' }) }],
  ])('goes on without asking GitHub when %s', async (_, branch, main) => {
    await commit('work', branch);
    await commit('origin', main);
    expect(await check()).toBeNull();
    expect(permissions).not.toHaveBeenCalled();
  });

  it.each([
    ['the branch changed no workflow file', { [CI]: lines({ 1: 'main' }) }],
    ['nobody changed a workflow file', { 'src/a.ts': lines({ 18: 'main' }) }],
  ])('neither fetches nor asks GitHub when %s', async (_, main) => {
    await commit('work', { 'src/a.ts': lines({ 1: 'branch' }) });
    await commit('origin', main);
    expect(await check()).toBeNull();
    expect(ran.map(([command]) => command)).toEqual(['diff']);
    expect(permissions).not.toHaveBeenCalled();
  });

  it('goes on once the branch has merged main', async () => {
    await commit('work', { [CI]: lines({ 1: 'branch' }) });
    await commit('origin', { [CI]: lines({ 18: 'main' }) });
    await gitIn('work')('pull', '-q', '--no-rebase', '--no-edit', 'origin', 'main');
    expect(await check()).toBeNull();
  });

  it.each([
    ['the App has the permission', async () => ({ workflows: 'write' }), 0],
    ['no App covers the repository', async () => null, 0],
    ['GitHub does not answer', async () => { throw new Error('fetch failed'); }, 1],
  ])('goes on when %s', async (_, answer, logged) => {
    permissions.mockImplementation(answer as never);
    await commit('work', { [CI]: lines({ 1: 'branch' }) });
    await commit('origin', { [CI]: lines({ 18: 'main' }) });
    expect(await check()).toBeNull();
    expect(log).toHaveBeenCalledTimes(logged);
  });

  it('refuses when the App may only read them', async () => {
    permissions.mockResolvedValue({ workflows: 'read' });
    await commit('work', { [CI]: lines({ 1: 'branch' }) });
    await commit('origin', { [CI]: lines({ 18: 'main' }) });
    expect(await check()).toEqual(['ci.yml']);
  });

  it('leaves a conflict to the merge itself, and says that it could not check', async () => {
    await commit('work', { [CI]: lines({ 1: 'branch' }) });
    await commit('origin', { [CI]: lines({ 1: 'main' }) });
    expect(await check()).toBeNull();
    expect(log).toHaveBeenCalledOnce();
  });
});
