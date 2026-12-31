/**
 * PAN-6944: release prerequisites read live evidence from the forge and the producer's origin.
 * The forge is stubbed; tags live in real local bare remotes, so annotated and lightweight tags,
 * local-only tags and unreachable remotes behave as git really does.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReleasePrereq } from '@overdeck/contracts';

const forgeMock = vi.hoisted(() => ({ findMergedArtifact: vi.fn() }));
vi.mock('../../../../src/lib/forge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/forge.js')>()),
  getForgeAdapter: () => ({ forge: 'github', findMergedArtifact: forgeMock.findMergedArtifact }),
}));
const registryMock = vi.hoisted(() => ({ repos: vi.fn(), mergeSet: vi.fn(), project: vi.fn() }));
vi.mock('../../../../src/lib/project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/project-repos.js')>()),
  resolveProjectReposForIssue: registryMock.repos,
}));
vi.mock('../../../../src/lib/merge-set.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/merge-set.js')>()),
  getMergeSet: registryMock.mergeSet,
}));
vi.mock('../../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/projects.js')>()),
  getProjectSync: registryMock.project,
}));

import { clearPipelineJournalCache, isPipelineStepEntry, readPipelineJournal } from '../../../../src/lib/cloister/pipeline-journal.js';
import {
  defaultReleaseEvidenceDeps,
  pinnedEvidenceFor,
  pinReleaseReceipt,
  readPinnedReceipt,
  readReleaseEvidence,
  RELEASE_RECEIPT_ENTRY,
  type MergedPr,
  type ProducerRepo,
  type ReleaseEvidenceDeps,
  type ReleaseReceipt,
} from '../../../../src/lib/orders/release-prereqs.js';

const execFileAsync = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgSign=false', '-c', 'init.defaultBranch=main', ...args],
    { cwd, env: GIT_ENV, encoding: 'utf8' },
  );
  return stdout.trim();
}

const PREREQ: ReleasePrereq = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };

interface Fixture {
  root: string;
  remote: string;
  dev: string;
  checkout: string;
  workspace: string;
  base: string;
}

const roots: string[] = [];

async function fixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'release-prereqs-'));
  roots.push(root);
  const remote = join(root, 'library.git');
  const dev = join(root, 'dev');
  const checkout = join(root, 'library');
  const workspace = join(root, 'svc-ws');
  mkdirSync(workspace);
  await git(root, 'init', '-q', '--bare', remote);
  await git(root, 'clone', '-q', remote, dev);
  await git(dev, 'commit', '-q', '--allow-empty', '-m', 'base');
  await git(dev, 'push', '-q', 'origin', 'HEAD:main');
  const base = await git(dev, 'rev-parse', 'HEAD');
  await git(root, 'clone', '-q', remote, checkout);
  return { root, remote, dev, checkout, workspace, base };
}

/** Lands LIB-7 on main in the remote: the producer's merge commit. */
async function landProducer(f: Fixture): Promise<string> {
  await git(f.dev, 'commit', '-q', '--allow-empty', '-m', 'Merge LIB-7');
  await git(f.dev, 'push', '-q', 'origin', 'HEAD:main');
  return git(f.dev, 'rev-parse', 'HEAD');
}

function producerRepo(f: Fixture, key = 'library'): ProducerRepo {
  return { key, repoPath: f.checkout, forge: 'github', sourceBranch: 'feature/lib-7', targetBranch: 'main', repository: `acme/${key}` };
}

function deps(f: Fixture, merged: (repo: ProducerRepo) => MergedPr | null, extraRepos: ProducerRepo[] = []): ReleaseEvidenceDeps {
  return {
    git: defaultReleaseEvidenceDeps.git,
    producerRepos: () => [producerRepo(f), ...extraRepos],
    findMergedPr: async (repo) => merged(repo),
  };
}

const mergedAt = (mergeCommit: string) => (): MergedPr => ({ url: 'https://github.com/acme/library/pull/7', id: '7', mergeCommit, baseRefName: 'main', isCrossRepository: false });

function receiptFor(evidence: ReleaseReceipt['evidence']): ReleaseReceipt {
  return { version: 1, issue: 'SVC-42', itemId: 'bump-library', revision: 'plan-1', evidence };
}

beforeEach(() => {
  forgeMock.findMergedArtifact.mockReset();
});

afterEach(() => {
  clearPipelineJournalCache();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('readReleaseEvidence', { timeout: 30_000 }, () => {
  it('merge alone waits', async () => {
    const f = await fixture();
    const merge = await landProducer(f);
    const result = await readReleaseEvidence(PREREQ, {}, deps(f, mergedAt(merge)));
    expect(result).toEqual({ state: 'waiting', reason: 'Waiting for library tag v2.4.0' });
  });

  it('waits while the producer has not merged, is parked, or has merged in only one of two members', async () => {
    const f = await fixture();
    const merge = await landProducer(f);
    await git(f.dev, 'tag', 'v2.4.0', merge);
    await git(f.dev, 'push', '-q', 'origin', 'v2.4.0');

    expect(await readReleaseEvidence(PREREQ, {}, deps(f, () => null))).toMatchObject({ state: 'waiting', reason: expect.stringContaining('LIB-7 to merge') });
    expect(await readReleaseEvidence(PREREQ, { producerParked: true }, deps(f, mergedAt(merge)))).toMatchObject({ state: 'waiting', reason: expect.stringContaining('parked') });
    const spanning = deps(f, (repo) => (repo.key === 'library' ? mergedAt(merge)() : null), [producerRepo(f, 'deploy')]);
    expect(await readReleaseEvidence(PREREQ, {}, spanning)).toMatchObject({ state: 'waiting', reason: expect.stringContaining('1 of 2 PRs merged') });
  });

  it('local, wrong and moved tags block', async () => {
    // Local-only: the tag is in the registered checkout but was never pushed.
    const local = await fixture();
    const localMerge = await landProducer(local);
    await git(local.checkout, 'fetch', '-q', 'origin');
    await git(local.checkout, 'tag', 'v2.4.0', localMerge);
    expect(await readReleaseEvidence(PREREQ, {}, deps(local, mergedAt(localMerge)))).toMatchObject({
      state: 'refused', reason: expect.stringContaining('exists only in the local checkout'),
    });

    // Wrong: the tag names an older commit, and the checkout has never fetched the merge.
    const older = await fixture();
    await git(older.dev, 'tag', '-a', 'v2.4.0', '-m', 'v2.4.0', older.base);
    await git(older.dev, 'push', '-q', 'origin', 'v2.4.0');
    const olderMerge = await landProducer(older);
    const wrong = await readReleaseEvidence(PREREQ, {}, deps(older, mergedAt(olderMerge)));
    expect(wrong.state).toBe('refused');
    expect(wrong).toMatchObject({ reason: expect.stringContaining(`Tag does not contain the merged commit ${olderMerge}`) });

    // Wrong: the merge is present locally, but the tag sits on a sibling commit.
    const sibling = await fixture();
    const siblingMerge = await landProducer(sibling);
    await git(sibling.checkout, 'fetch', '-q', 'origin');
    await git(sibling.dev, 'checkout', '-q', '-b', 'side', sibling.base);
    await git(sibling.dev, 'commit', '-q', '--allow-empty', '-m', 'unrelated');
    await git(sibling.dev, 'tag', 'v2.4.0');
    await git(sibling.dev, 'push', '-q', 'origin', 'v2.4.0');
    expect(await readReleaseEvidence(PREREQ, {}, deps(sibling, mergedAt(siblingMerge)))).toMatchObject({
      state: 'refused', reason: expect.stringContaining(`Tag does not contain the merged commit ${siblingMerge}`),
    });

    // Moved: accepted and pinned, then the tag is re-pointed on origin.
    const moved = await fixture();
    const movedMerge = await landProducer(moved);
    await git(moved.dev, 'tag', '-a', 'v2.4.0', '-m', 'v2.4.0', movedMerge);
    await git(moved.dev, 'push', '-q', 'origin', 'v2.4.0');
    const movedDeps = deps(moved, mergedAt(movedMerge));
    const accepted = await readReleaseEvidence(PREREQ, {}, movedDeps);
    expect(accepted.state).toBe('satisfied');
    if (accepted.state !== 'satisfied') return;
    const receiptDeps = { workspacePath: () => moved.workspace };
    pinReleaseReceipt('SVC-42', receiptFor([accepted.evidence]), {}, receiptDeps);
    await git(moved.dev, 'commit', '-q', '--allow-empty', '-m', 'after');
    await git(moved.dev, 'tag', '-f', '-a', 'v2.4.0', '-m', 'v2.4.0 again');
    await git(moved.dev, 'push', '-q', '-f', 'origin', 'v2.4.0');
    const pinned = pinnedEvidenceFor(readPinnedReceipt('SVC-42', { itemId: 'bump-library', revision: 'plan-1', prereqs: [PREREQ] }, receiptDeps), PREREQ);
    expect(pinned).toEqual(accepted.evidence);
    expect(await readReleaseEvidence(PREREQ, { pinned }, movedDeps)).toMatchObject({
      state: 'refused', reason: expect.stringContaining('moved from'),
    });
  });

  it('accepts an annotated tag, returns its object and commit, updates no local tag and records one receipt', async () => {
    const f = await fixture();
    const merge = await landProducer(f);
    await git(f.dev, 'tag', '-a', 'v2.4.0', '-m', 'v2.4.0', merge);
    await git(f.dev, 'push', '-q', 'origin', 'v2.4.0');
    const tagObject = await git(f.dev, 'rev-parse', 'refs/tags/v2.4.0');
    expect(tagObject).not.toBe(merge);

    const result = await readReleaseEvidence(PREREQ, {}, deps(f, mergedAt(merge)));
    expect(result).toEqual({ state: 'satisfied', evidence: { ...PREREQ, object: tagObject, commit: merge } });
    expect(await git(f.checkout, 'tag', '-l')).toBe('');
    if (result.state !== 'satisfied') return;

    const receiptDeps = { workspacePath: () => f.workspace };
    pinReleaseReceipt('SVC-42', receiptFor([result.evidence]), {}, receiptDeps);
    // A second read after a restart pins the same evidence again: still one receipt.
    clearPipelineJournalCache();
    const again = await readReleaseEvidence(PREREQ, {}, deps(f, mergedAt(merge)));
    if (again.state !== 'satisfied') throw new Error(`expected satisfied, got ${again.state}`);
    pinReleaseReceipt('SVC-42', receiptFor([again.evidence]), {}, receiptDeps);
    const receipts = readPipelineJournal(f.workspace).filter((entry) => entry.type === RELEASE_RECEIPT_ENTRY);
    expect(receipts).toHaveLength(1);
    expect(isPipelineStepEntry(receipts[0]!)).toBe(false);
    expect(readPinnedReceipt('SVC-42', { itemId: 'bump-library', revision: 'plan-1', prereqs: [PREREQ] }, receiptDeps)?.evidence)
      .toEqual([{ ...PREREQ, object: tagObject, commit: merge }]);
  });

  it('fetches nothing with noFetch, and accepts a tag that the checkout already has (PAN-8202)', async () => {
    const f = await fixture();
    const merge = await landProducer(f);
    await git(f.dev, 'tag', '-a', 'v2.4.0', '-m', 'v2.4.0', merge);
    await git(f.dev, 'push', '-q', 'origin', 'v2.4.0');
    const tagObject = await git(f.dev, 'rev-parse', 'refs/tags/v2.4.0');

    const missing = await readReleaseEvidence(PREREQ, { noFetch: true }, deps(f, mergedAt(merge)));
    expect(missing).toMatchObject({ state: 'error', reason: expect.stringContaining('a dry run fetches nothing') });
    await expect(git(f.checkout, 'cat-file', '-e', tagObject)).rejects.toThrow();

    await git(f.checkout, 'fetch', '-q', '--no-tags', 'origin', 'refs/tags/v2.4.0');
    expect(await readReleaseEvidence(PREREQ, { noFetch: true }, deps(f, mergedAt(merge)))).toMatchObject({ state: 'satisfied' });
  });

  it('accepts a lightweight tag on a descendant of the merge and records one receipt', async () => {
    const f = await fixture();
    const merge = await landProducer(f);
    await git(f.dev, 'commit', '-q', '--allow-empty', '-m', 'release 2.4.0');
    const release = await git(f.dev, 'rev-parse', 'HEAD');
    await git(f.dev, 'push', '-q', 'origin', 'HEAD:main');
    await git(f.dev, 'tag', 'v2.4.0', release);
    await git(f.dev, 'push', '-q', 'origin', 'v2.4.0');

    const result = await readReleaseEvidence(PREREQ, {}, deps(f, mergedAt(merge)));
    expect(result).toEqual({ state: 'satisfied', evidence: { ...PREREQ, object: release, commit: release } });
    if (result.state !== 'satisfied') return;
    const receiptDeps = { workspacePath: () => f.workspace };
    const receipt = receiptFor([result.evidence]);
    pinReleaseReceipt('SVC-42', receipt, {}, receiptDeps);
    pinReleaseReceipt('SVC-42', receipt, {}, receiptDeps);
    expect(readPipelineJournal(f.workspace).filter((entry) => entry.type === RELEASE_RECEIPT_ENTRY)).toHaveLength(1);
  });

  it('returns a retryable error for an unreachable remote, distinct from an absent tag', async () => {
    const f = await fixture();
    const merge = await landProducer(f);
    expect(await readReleaseEvidence(PREREQ, {}, deps(f, mergedAt(merge)))).toMatchObject({ state: 'waiting' });
    await git(f.checkout, 'remote', 'set-url', 'origin', join(f.root, 'gone.git'));
    const result = await readReleaseEvidence(PREREQ, {}, deps(f, mergedAt(merge)));
    expect(result).toMatchObject({ state: 'error', retryable: true, reason: expect.stringContaining('Cannot read library tag v2.4.0 from origin') });
  });

  it('returns a retryable error when the forge cannot be read, and refuses fork or wrong-target merges', async () => {
    const f = await fixture();
    const merge = await landProducer(f);
    const unreadable: ReleaseEvidenceDeps = { ...deps(f, () => null), findMergedPr: async () => { throw new Error('gh: HTTP 502'); } };
    expect(await readReleaseEvidence(PREREQ, {}, unreadable)).toMatchObject({ state: 'error', retryable: true });
    expect(await readReleaseEvidence(PREREQ, {}, deps(f, () => ({ ...mergedAt(merge)(), isCrossRepository: true })))).toMatchObject({ state: 'refused' });
    expect(await readReleaseEvidence(PREREQ, {}, deps(f, () => ({ ...mergedAt(merge)(), baseRefName: 'develop' })))).toMatchObject({ state: 'refused' });
    expect(await readReleaseEvidence(PREREQ, {}, deps(f, () => ({ url: 'x' })))).toMatchObject({ state: 'refused', reason: expect.stringContaining('no merge commit') });
    expect(await readReleaseEvidence({ ...PREREQ, tag: 'v2.*' }, {}, deps(f, mergedAt(merge)))).toMatchObject({ state: 'refused' });
  });
});

describe('release receipts', () => {
  const evidence = { ...PREREQ, object: 'a'.repeat(40), commit: 'b'.repeat(40) };

  it('refuses a different pin for the same key unless re-verified, and needs the home worktree', () => {
    const root = mkdtempSync(join(tmpdir(), 'release-receipt-'));
    roots.push(root);
    const receiptDeps = { workspacePath: () => root };
    pinReleaseReceipt('SVC-42', receiptFor([evidence]), {}, receiptDeps);
    const moved = receiptFor([{ ...evidence, object: 'c'.repeat(40) }]);
    expect(() => pinReleaseReceipt('SVC-42', moved, {}, receiptDeps)).toThrow(/re-verify/);
    expect(pinReleaseReceipt('SVC-42', moved, { reverify: true }, receiptDeps).evidence[0]!.object).toBe('c'.repeat(40));
    expect(() => pinReleaseReceipt('SVC-42', receiptFor([evidence]), {}, { workspacePath: () => join(root, 'missing') })).toThrow(/home worktree/);
  });

  it('appends a delivery that adds a notified session to the same evidence', () => {
    const root = mkdtempSync(join(tmpdir(), 'release-receipt-'));
    roots.push(root);
    const receiptDeps = { workspacePath: () => root };
    pinReleaseReceipt('SVC-42', receiptFor([evidence]), {}, receiptDeps);
    const delivered = { ...receiptFor([evidence]), notifiedSession: 'session-1' };
    expect(pinReleaseReceipt('SVC-42', delivered, {}, receiptDeps).notifiedSession).toBe('session-1');
    pinReleaseReceipt('SVC-42', delivered, {}, receiptDeps);
    expect(readPipelineJournal(root).filter((entry) => entry.type === RELEASE_RECEIPT_ENTRY)).toHaveLength(2);
    expect(readPinnedReceipt('SVC-42', { itemId: 'bump-library', revision: 'plan-1', prereqs: [PREREQ] }, receiptDeps)?.notifiedSession).toBe('session-1');
  });
});

describe('default forge lookup', () => {
  it('completes a linked PR that the forge answers without a merge commit from the branch lookup of the same PR', async () => {
    const repo: ProducerRepo = { key: 'library', repoPath: '/nowhere', forge: 'github', sourceBranch: 'feature/lib-7', targetBranch: 'main', artifactUrl: 'https://github.com/acme/library/pull/7' };
    forgeMock.findMergedArtifact
      .mockResolvedValueOnce({ forge: 'github', created: false, id: '7', url: repo.artifactUrl, baseRefName: 'main' })
      .mockResolvedValueOnce({ forge: 'github', created: false, id: '7', mergeCommitOid: 'd'.repeat(40), isCrossRepository: false });
    expect(await defaultReleaseEvidenceDeps.findMergedPr(repo)).toMatchObject({ id: '7', mergeCommit: 'd'.repeat(40), baseRefName: 'main' });
    expect(forgeMock.findMergedArtifact.mock.calls[1]![0]).toEqual({ sourceBranch: 'feature/lib-7', targetBranch: 'main', cwd: '/nowhere' });

    forgeMock.findMergedArtifact
      .mockResolvedValueOnce({ forge: 'github', created: false, id: '7', url: repo.artifactUrl })
      .mockResolvedValueOnce({ forge: 'github', created: false, id: '8', mergeCommitOid: 'e'.repeat(40) });
    expect((await defaultReleaseEvidenceDeps.findMergedPr(repo))?.mergeCommit).toBeUndefined();
  });
});

describe('default producer repositories', () => {
  it('lists the required repositories with the stored merge-set link and the forge slug', () => {
    registryMock.repos.mockReturnValue([
      { projectKey: 'library', projectPath: '/p/library', repoKey: 'library', repoPath: '/p/library', forge: 'github', sourceBranch: 'feature/lib-7', targetBranch: 'main', mergeOrder: 0, required: true },
      { projectKey: 'library', projectPath: '/p/library', repoKey: 'docs', repoPath: '/p/library/docs', forge: 'github', sourceBranch: 'feature/lib-7', targetBranch: 'main', mergeOrder: 1, required: false },
    ]);
    registryMock.mergeSet.mockReturnValue({ repos: [{ repoKey: 'library', artifactUrl: 'https://github.com/acme/library/pull/7', artifactId: '7' }] });
    registryMock.project.mockImplementation((key: string) => (key === 'library' ? { github_repo: 'acme/library' } : null));
    expect(defaultReleaseEvidenceDeps.producerRepos('LIB-7')).toEqual([{
      key: 'library', repoPath: '/p/library', forge: 'github', sourceBranch: 'feature/lib-7', targetBranch: 'main',
      repository: 'acme/library', artifactUrl: 'https://github.com/acme/library/pull/7', artifactId: '7',
    }]);
    registryMock.repos.mockReturnValue(null);
    expect(defaultReleaseEvidenceDeps.producerRepos('LIB-7')).toBeNull();
  });
});
