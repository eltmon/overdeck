/**
 * PAN-7130: the stored-merged-PR fallback reads a `conversation_pull_requests`
 * row the sync sweep already wrote — no forge read. `findProjectByPath`,
 * `inferProjectForge`, `isPolyrepoProject` and `gitHubRepoForListing` are
 * mocked so the test never touches git or projects.yaml; only the real
 * `conversation_pull_requests` table (via a throwaway `overdeck.db`) matters.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';

const mocks = vi.hoisted(() => ({
  findProjectByPath: vi.fn((): { github_repo?: string } | null => ({ github_repo: 'eltmon/demo' })),
  inferProjectForge: vi.fn((): 'github' | 'gitlab' | null => 'github'),
  isPolyrepoProject: vi.fn(() => false),
  gitHubRepoForListing: vi.fn(async () => 'eltmon/demo'),
}));

vi.mock('../../../../src/lib/projects.js', () => ({ findProjectByPath: mocks.findProjectByPath }));
vi.mock('../../../../src/lib/project-repos.js', () => ({ inferProjectForge: mocks.inferProjectForge }));
vi.mock('../../../../src/lib/overdeck/github-member-prs.js', () => ({ isPolyrepoProject: mocks.isPolyrepoProject }));
vi.mock('../../../../src/lib/overdeck/github-listing-repos.js', () => ({ gitHubRepoForListing: mocks.gitHubRepoForListing }));

const { readStoredMergedPrs } = await import('../../../../src/lib/overdeck/stored-merged-prs.js');
const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
const { getOverdeckDatabase } = await import('../../../../src/lib/overdeck/infra.js');

let odb: OverdeckTestDb;
let conversationCounter = 0;

beforeEach(() => {
  odb = setupOverdeckTestDb();
  vi.clearAllMocks();
  mocks.findProjectByPath.mockReturnValue({ github_repo: 'eltmon/demo' });
  mocks.inferProjectForge.mockReturnValue('github');
  mocks.isPolyrepoProject.mockReturnValue(false);
  mocks.gitHubRepoForListing.mockResolvedValue('eltmon/demo');
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
});

function seedLink(opts: {
  repository?: string;
  number: number;
  url: string;
  state: 'merged' | 'open' | 'closed';
  headBranch: string | null;
  title?: string;
  dismissed?: boolean;
}): void {
  conversationCounter += 1;
  const name = `conv-${conversationCounter}`;
  createConversation({ name, tmuxSession: `tmux-${name}`, cwd: '/tmp/stored-merged-prs-test' });
  const conversationId = getOverdeckDatabase()
    .prepare('SELECT id FROM conversations WHERE name = ?').get<{ id: string }>(name)!.id;
  const snapshot = JSON.stringify({ state: opts.state, headBranch: opts.headBranch, title: opts.title ?? 'A title' });
  getOverdeckDatabase().prepare(`
    INSERT INTO conversation_pull_requests (conversation_id, host, repository, number, url, source, linked_at, dismissed_at, snapshot_json)
    VALUES (?, 'github.com', ?, ?, ?, 'branch', ?, ?, ?)
  `).run(
    conversationId, opts.repository ?? 'eltmon/demo', opts.number, opts.url,
    Date.now(), opts.dismissed ? Date.now() : null, snapshot,
  );
}

describe('readStoredMergedPrs (PAN-7130)', () => {
  it('(ac1) reads a stored merged PR for feature/<id> in the project repository', async () => {
    seedLink({ number: 42, url: 'https://github.com/eltmon/demo/pull/42', state: 'merged', headBranch: 'feature/pan-9001' });

    const result = await readStoredMergedPrs('/repo/demo', ['PAN-9001']);

    expect(result.get('PAN-9001')).toMatchObject({
      pr: { url: 'https://github.com/eltmon/demo/pull/42', number: 42, merged: true, checks: 'green', reviewState: 'none', mergeable: null },
      title: 'A title',
    });
  });

  it('includes a dismissed link: the dismissal is about the conversation, not the merge', async () => {
    seedLink({ number: 43, url: 'https://github.com/eltmon/demo/pull/43', state: 'merged', headBranch: 'feature/pan-9002', dismissed: true });

    const result = await readStoredMergedPrs('/repo/demo', ['PAN-9002']);

    expect(result.get('PAN-9002')?.pr.number).toBe(43);
  });

  it('ignores an open or closed-unmerged PR', async () => {
    seedLink({ number: 44, url: 'https://github.com/eltmon/demo/pull/44', state: 'open', headBranch: 'feature/pan-9003' });

    const result = await readStoredMergedPrs('/repo/demo', ['PAN-9003']);

    expect(result.has('PAN-9003')).toBe(false);
  });

  it('keeps the highest PR number when several rows share one branch', async () => {
    seedLink({ number: 50, url: 'https://github.com/eltmon/demo/pull/50', state: 'merged', headBranch: 'feature/pan-9004' });
    seedLink({ number: 51, url: 'https://github.com/eltmon/demo/pull/51', state: 'merged', headBranch: 'feature/pan-9004' });

    const result = await readStoredMergedPrs('/repo/demo', ['PAN-9004']);

    expect(result.get('PAN-9004')?.pr.number).toBe(51);
  });

  it('(ac4) returns no entry for a stored PR of another repository with the same branch name', async () => {
    seedLink({ number: 60, url: 'https://github.com/other/repo/pull/60', state: 'merged', headBranch: 'feature/pan-9005', repository: 'other/repo' });

    const result = await readStoredMergedPrs('/repo/demo', ['PAN-9005']);

    expect(result.has('PAN-9005')).toBe(false);
  });

  it('returns an empty map for a polyrepo project', async () => {
    mocks.isPolyrepoProject.mockReturnValue(true);
    seedLink({ number: 61, url: 'https://github.com/eltmon/demo/pull/61', state: 'merged', headBranch: 'feature/pan-9006' });

    const result = await readStoredMergedPrs('/repo/demo', ['PAN-9006']);

    expect(result.size).toBe(0);
  });

  it('returns an empty map for a GitLab project', async () => {
    mocks.inferProjectForge.mockReturnValue('gitlab');
    seedLink({ number: 62, url: 'https://github.com/eltmon/demo/pull/62', state: 'merged', headBranch: 'feature/pan-9007' });

    const result = await readStoredMergedPrs('/repo/demo', ['PAN-9007']);

    expect(result.size).toBe(0);
  });

  it('returns an empty map when the checkout has no resolvable GitHub repository', async () => {
    mocks.gitHubRepoForListing.mockResolvedValue(null);
    seedLink({ number: 63, url: 'https://github.com/eltmon/demo/pull/63', state: 'merged', headBranch: 'feature/pan-9008' });

    const result = await readStoredMergedPrs('/repo/demo', ['PAN-9008']);

    expect(result.size).toBe(0);
  });

  it('returns an empty map for no issue ids, with no database read', async () => {
    const result = await readStoredMergedPrs('/repo/demo', []);
    expect(result.size).toBe(0);
    expect(mocks.gitHubRepoForListing).not.toHaveBeenCalled();
  });

  it('returns an empty map, never throwing, when the read fails', async () => {
    mocks.gitHubRepoForListing.mockRejectedValue(new Error('boom'));
    const result = await readStoredMergedPrs('/repo/demo', ['PAN-9009']);
    expect(result.size).toBe(0);
  });
});
