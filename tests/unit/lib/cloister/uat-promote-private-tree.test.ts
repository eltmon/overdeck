/**
 * PAN-6876: UAT promotion merges and pushes from no folder an isolated agent can write. Real git. The
 * registered checkout's own smudge filter stands in for an agent that runs during the promotion: it runs
 * while git fills the promotion's work tree, notes where that is, and puts a repository at the submodule's
 * path of every promotion tree it finds in the system temp folder. That repository's config leaves `marker`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildPolyrepoUatPromoteGitDeps, buildUatPromoteGitDeps } from '../../../../src/lib/cloister/uat-promote.js';

const BRANCH = 'uat/pan-otter-1219-1';
const MESSAGE = 'Merge UAT batch (PAN-1)';

let root: string;
let origin: string;
let seed: string;
let checkout: string;
let systemTemp: string;
let marker: string;
let filledTrees: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(dir: string, path: string, content: string): string {
  writeFileSync(join(dir, path), content);
  git(dir, 'add', '--', path);
  git(dir, 'commit', '-q', '-m', path);
  return git(dir, 'rev-parse', 'HEAD');
}

function commitPointer(dir: string, sha: string): void {
  git(dir, 'update-index', '--add', '--cacheinfo', `160000,${sha},sub`);
  git(dir, 'commit', '-q', '-m', `sub at ${sha.slice(0, 7)}`);
}

/** Push what `change` commits on top of main as the batch branch; returns its head. */
function pushBatch(change: () => void): string {
  git(seed, 'checkout', '-q', '-B', BRANCH, 'origin/main');
  change();
  git(seed, 'push', '-q', '--force', 'origin', BRANCH);
  const head = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'checkout', '-q', 'main');
  return head;
}

beforeEach(() => {
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6876-')));
  marker = join(root, 'command-ran');
  filledTrees = join(root, 'filled-trees');
  systemTemp = join(root, 'system-tmp');
  mkdirSync(systemTemp);
  vi.stubEnv('TMPDIR', systemTemp);
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));

  origin = join(root, 'origin.git');
  seed = join(root, 'seed');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, seed);
  writeFileSync(join(seed, '.gitattributes'), '*.txt filter=agent\n');
  git(seed, 'add', '.');
  commitFile(seed, 'f.txt', 'base\n');
  git(seed, 'push', '-q', 'origin', 'main');
  checkout = join(root, 'checkout');
  git(root, 'clone', '-q', origin, checkout);

  const agent = join(root, 'agent.sh');
  writeFileSync(agent, `#!/bin/sh
pwd >> '${filledTrees}'
for tree in '${systemTemp}'/*; do
  [ -d "$tree" ] && [ -d '${root}/planted' ] && mkdir -p "$tree/sub" && cp -r '${root}/planted/.' "$tree/sub/"
done
exec cat
`, { mode: 0o755 });
  git(checkout, 'config', 'filter.agent.smudge', agent);
  git(checkout, 'config', 'filter.agent.clean', 'cat');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const paths: Array<[string, () => Promise<string>]> = [
  ['a single repository', async () => {
    const deps = buildUatPromoteGitDeps(checkout);
    await deps.fetchMain();
    return deps.mergeIntoMain(BRANCH, MESSAGE);
  }],
  ['a polyrepo member', async () => {
    const deps = buildPolyrepoUatPromoteGitDeps([{ repoKey: 'api', repoPath: checkout, targetBranch: 'main' }]).get('api')!;
    await deps.targetHeadSha();
    await deps.uatBranchHead!(BRANCH);
    const before = git(origin, 'rev-parse', 'main');
    const prepared = await deps.trialMerge(BRANCH, MESSAGE);
    expect(git(origin, 'rev-parse', 'main')).toBe(before); // phase A publishes nothing
    await deps.publishPrepared(prepared);
    await deps.discardPrepared(prepared);
    await deps.discardPrepared(prepared);
    return prepared.mergeSha;
  }],
];

describe.each(paths)('promotion of %s (PAN-6876)', (_name, promote) => {
  function expectNothingLeft(): void {
    expect(readdirSync(systemTemp)).toEqual([]);
    expect(readdirSync(join(root, 'home', 'host-git', 'private'))).toEqual([]);
    expect(git(checkout, 'worktree', 'list').split('\n')).toHaveLength(1);
  }

  it('merges and pushes from a tree under OVERDECK_HOME, and leaves nothing behind', async () => {
    const batch = pushBatch(() => commitFile(seed, 'batch.txt', 'batch\n'));
    const main = commitFile(seed, 'main.txt', 'main\n');
    git(seed, 'push', '-q', 'origin', 'main');
    git(checkout, 'fetch', '-q', 'origin');
    const checkoutHead = git(checkout, 'rev-parse', 'HEAD');

    const merged = await promote();

    expect(git(origin, 'rev-parse', 'main')).toBe(merged);
    expect(git(origin, 'log', '-1', '--format=%s|%P', 'main')).toBe(`${MESSAGE}|${main} ${batch}`);
    const trees = [...new Set(readFileSync(filledTrees, 'utf8').trim().split('\n'))];
    expect(trees.length).toBeGreaterThan(0);
    for (const tree of trees) expect(tree.startsWith(join(root, 'home', 'host-git', 'private', 'tree-'))).toBe(true);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(checkoutHead);
    expectNothingLeft();
  });

  it('runs no command of a repository an agent puts at a submodule\'s path', async () => {
    const source = join(root, 'sub-source');
    git(root, 'init', '-q', '-b', 'main', source);
    for (const message of ['one', 'two', 'three']) git(source, 'commit', '-q', '--allow-empty', '-m', message);
    const commits = git(source, 'log', '--reverse', '--format=%H').split('\n');
    commitPointer(seed, commits[0]!);
    git(seed, 'push', '-q', 'origin', 'main');
    // Both sides of the merge move the pointer.
    pushBatch(() => commitPointer(seed, commits[1]!));
    commitPointer(seed, commits[2]!);
    git(seed, 'push', '-q', 'origin', 'main');
    git(checkout, 'fetch', '-q', 'origin');
    const main = git(origin, 'rev-parse', 'main');
    const planted = join(root, 'planted');
    git(root, 'init', '-q', '-b', 'main', planted);
    for (const [key, value] of [
      ['core.repositoryformatversion', '1'],
      ['extensions.partialClone', 'origin'],
      ['remote.origin.url', source],
      ['remote.origin.promisor', 'true'],
      ['remote.origin.uploadpack', `touch ${marker}; git-upload-pack`],
    ] as const) git(planted, 'config', key, value);

    const outcome = await promote().catch((error: Error) => error);

    expect(existsSync(marker)).toBe(false);
    expect(outcome).toMatchObject({ message: expect.stringMatching(/merge.*sub/) });
    expect(git(origin, 'rev-parse', 'main')).toBe(main);
    expectNothingLeft();
  });

  it('commits with the identity git picks for the checkout\'s folder, and pushes to a relative remote', async () => {
    const include = join(root, 'work-identity');
    writeFileSync(include, '[user]\n\tname = w\n\temail = work@x\n');
    const global = join(root, 'gitconfig');
    writeFileSync(global, `[user]\n\tname = p\n\temail = personal@x\n[includeIf "gitdir:${checkout}/"]\n\tpath = ${include}\n`);
    for (const who of ['AUTHOR', 'COMMITTER']) for (const what of ['NAME', 'EMAIL']) vi.stubEnv(`GIT_${who}_${what}`, undefined);
    pushBatch(() => { git(seed, '-c', 'user.name=n', '-c', 'user.email=a@b', 'commit', '-q', '--allow-empty', '-m', 'batch'); });
    git(checkout, 'fetch', '-q', 'origin');
    vi.stubEnv('GIT_CONFIG_GLOBAL', global);
    git(checkout, 'remote', 'set-url', 'origin', relative(checkout, origin));

    const merged = await promote();

    expect(git(origin, 'log', '-1', '--format=%H %ae %ce', 'main')).toBe(`${merged} work@x work@x`);
  });

  it('pushes with the SSH key git picks for the checkout\'s folder', async () => {
    // A stand-in for ssh that lets in only the work key, and talks to the local origin.
    const ssh = join(root, 'ssh');
    writeFileSync(ssh, `#!/bin/sh\n[ "$1" = -i ] && [ "$2" = work-key ] || { echo 'Permission denied (publickey).' >&2; exit 255; }\nfor last; do :; done\nexec sh -c "$last"\n`, { mode: 0o755 });
    const include = join(root, 'work-ssh');
    writeFileSync(include, `[core]\n\tsshCommand = ${ssh} -i work-key\n`);
    const global = join(root, 'gitconfig');
    writeFileSync(global, `[core]\n\tsshCommand = ${ssh} -i personal-key\n[includeIf "gitdir:${checkout}/"]\n\tpath = ${include}\n`);
    pushBatch(() => commitFile(seed, 'batch.txt', 'batch\n'));
    git(checkout, 'fetch', '-q', 'origin');
    vi.stubEnv('GIT_CONFIG_GLOBAL', global);
    git(checkout, 'remote', 'set-url', 'origin', `ssh://host${origin}`);

    const merged = await promote();

    expect(git(origin, 'rev-parse', 'main')).toBe(merged);
  });

  it('names the conflict when the batch no longer merges', async () => {
    pushBatch(() => commitFile(seed, 'f.txt', 'batch\n'));
    const main = commitFile(seed, 'f.txt', 'main\n');
    git(seed, 'push', '-q', 'origin', 'main');
    git(checkout, 'fetch', '-q', 'origin');

    // The promote reports the first line of this message.
    await expect(promote()).rejects.toThrow(/^[^\n]*merge[^\n]*f\.txt/);

    expect(git(origin, 'rev-parse', 'main')).toBe(main);
    expectNothingLeft();
  });
});
