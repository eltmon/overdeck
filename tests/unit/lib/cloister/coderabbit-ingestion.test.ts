/**
 * Tests for coderabbit-ingestion.ts (PAN-2374)
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  fetchCodeRabbitFindings,
  fetchCodeRabbitHeadStatus,
  fetchCodeRabbitHeadThreads,
  fetchPullRequestSettlementFacts,
  type CodeRabbitFinding,
  type GhRunner,
} from '../../../../src/lib/cloister/coderabbit-ingestion.js';
import { lookupPullRequestNumberForBranch } from '../../../../src/lib/github-pr-lookup.js';
import { postPrComment } from '../../../../src/lib/cloister/review-verdict-feedback.js';

const { mockRunGh } = vi.hoisted(() => ({
  mockRunGh: vi.fn<(args: string[], options?: Record<string, unknown>) => Promise<{ stdout: string }>>(),
}));

// PAN-6698: gh goes through the metered door, which takes an argument vector.
vi.mock('../../../../src/lib/github-quota/run-gh.js', () => ({ runGh: mockRunGh }));

vi.mock('../../../../src/lib/github-pr-lookup.js', () => ({
  lookupPullRequestNumberForBranch: vi.fn(),
}));

vi.mock('../../../../src/lib/cloister/review-verdict-feedback.js', () => ({
  postPrComment: vi.fn(),
}));

const mockLookupPullRequestNumberForBranch = vi.mocked(lookupPullRequestNumberForBranch);
const mockPostPrComment = vi.mocked(postPrComment);

const REPO_VIEW = { stdout: JSON.stringify({ owner: { login: 'eltmon' }, name: 'overdeck' }) };
const isRepoView = (args: string[]) => args[0] === 'repo' && args[1] === 'view';

function givenRepoView() {
  mockRunGh.mockImplementation((args) => Promise.resolve(isRepoView(args) ? REPO_VIEW : { stdout: '[]' }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockLookupPullRequestNumberForBranch.mockResolvedValue(42);
  mockPostPrComment.mockResolvedValue(true);
});

describe('fetchCodeRabbitFindings', () => {
  it('returns empty array when no CodeRabbit entries exist', async () => {
    givenRepoView();

    const result = await fetchCodeRabbitFindings({ workspace: '/tmp/ws', branch: 'feature/pan-2374' });

    expect(result).toEqual([]);
  });

  it('returns empty array and never throws when PR cannot be resolved', async () => {
    mockLookupPullRequestNumberForBranch.mockResolvedValue(null);
    givenRepoView();

    const result = await fetchCodeRabbitFindings({ workspace: '/tmp/ws', branch: 'feature/pan-2374' });

    expect(result).toEqual([]);
  });

  it('returns empty array and never throws when gh api rejects', async () => {
    mockRunGh.mockImplementation((args) => (isRepoView(args) ? Promise.resolve(REPO_VIEW) : Promise.reject(new Error('network error'))));

    const result = await fetchCodeRabbitFindings({ workspace: '/tmp/ws', branch: 'feature/pan-2374' });

    expect(result).toEqual([]);
  });

  it('returns findings from coderabbitai[bot] reviews and inline comments', async () => {
    mockRunGh.mockImplementation((args) => {
      if (isRepoView(args)) return Promise.resolve(REPO_VIEW);
      if (args[1] === 'repos/eltmon/overdeck/pulls/42/reviews?per_page=100') {
        return Promise.resolve({
          stdout: JSON.stringify([
            { id: 1, user: { login: 'coderabbitai[bot]' }, body: 'Consider extracting this.', state: 'COMMENTED', html_url: 'https://github.com/eltmon/overdeck/pull/42#discussion_r1' },
            { id: 2, user: { login: 'coderabbitai[bot]' }, body: 'Dismissed finding', state: 'DISMISSED', html_url: 'https://github.com/eltmon/overdeck/pull/42#discussion_r2' },
          ]),
        });
      }
      if (args[1] === 'repos/eltmon/overdeck/pulls/42/comments?per_page=100') {
        return Promise.resolve({
          stdout: JSON.stringify([
            { id: 10, user: { login: 'coderabbitai[bot]' }, body: 'Unused import.', path: 'src/lib/foo.ts', line: 7, html_url: 'https://github.com/eltmon/overdeck/pull/42#discussion_r10' },
          ]),
        });
      }
      return Promise.resolve({ stdout: '[]' });
    });

    const result = await fetchCodeRabbitFindings({ workspace: '/tmp/ws', branch: 'feature/pan-2374' });

    // Each endpoint, query string included, is one argv element; the timeouts and buffer are unchanged.
    expect(mockRunGh.mock.calls).toEqual([
      [['repo', 'view', '--json', 'owner,name'], { caller: 'review', cwd: '/tmp/ws', timeout: 15000 }],
      [['api', 'repos/eltmon/overdeck/pulls/42/reviews?per_page=100'], { caller: 'review', timeout: 15000, maxBuffer: 8 * 1024 * 1024 }],
      [['api', 'repos/eltmon/overdeck/pulls/42/comments?per_page=100'], { caller: 'review', timeout: 15000, maxBuffer: 8 * 1024 * 1024 }],
    ]);
    expect(result).toHaveLength(2);
    expect(result).toContainEqual<CodeRabbitFinding>({
      body: 'Consider extracting this.',
      url: 'https://github.com/eltmon/overdeck/pull/42#discussion_r1',
    });
    expect(result).toContainEqual<CodeRabbitFinding>({
      path: 'src/lib/foo.ts',
      line: 7,
      body: 'Unused import.',
      url: 'https://github.com/eltmon/overdeck/pull/42#discussion_r10',
    });
  });

  it('contains no execSync usage in the source file', async () => {
    // This assertion is structural: execSync would block the event loop and
    // violates the dashboard server async-only rule.
    const { readFile } = await import('node:fs/promises');
    const source = await readFile('src/lib/cloister/coderabbit-ingestion.ts', 'utf-8');
    expect(source).not.toMatch(/execSync/);
  });
});


describe('fetchPullRequestSettlementFacts (PAN-5218)', () => {
  const SINCE = '2026-11-13T21:00:00Z';
  const commitList = [
    { sha: 'later', date: '2026-11-13T21:05:00Z', parents: 1 },
    { sha: 'merge', date: '2026-11-13T21:06:00Z', parents: 2 },
    { sha: 'earlier', date: '2026-11-13T20:55:00Z', parents: 1 },
    { sha: 'later2', date: '2026-11-13T21:07:00Z', parents: 1 },
  ].map((row) => JSON.stringify(row)).join('\n');
  const replies = [
    { in_reply_to_id: 11, login: 'eltmon' },
    { in_reply_to_id: 12, login: 'coderabbitai[bot]' },
    { in_reply_to_id: 11, login: 'overdeck-agent[bot]' },
  ].map((row) => JSON.stringify(row)).join('\n');

  function fakeGh(overrides: Record<string, () => Promise<string>> = {}): GhRunner & ReturnType<typeof vi.fn> {
    return vi.fn(async (args: string[]) => {
      const path = args.find((arg) => arg.startsWith('repos/')) ?? '';
      for (const [key, respond] of Object.entries(overrides)) if (path.includes(key)) return respond();
      if (path.includes('/pulls/42/commits')) return commitList;
      if (path.includes('/pulls/42/comments')) return replies;
      if (path.endsWith('/commits/later')) return JSON.stringify(['src/a.ts']);
      if (path.endsWith('/commits/later2')) return JSON.stringify(['src/b.ts', 'src/c.ts']);
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    }) as GhRunner & ReturnType<typeof vi.fn>;
  }

  it('dates commits by author, which a rebase keeps, not by committer', async () => {
    const gh = fakeGh();
    await fetchPullRequestSettlementFacts('eltmon/overdeck', 42, SINCE, gh);
    const listCall = gh.mock.calls.map(([args]) => args as string[]).find((args) => args.some((arg) => arg.includes('/pulls/42/commits')))!;
    expect(listCall[listCall.indexOf('--jq') + 1]).toContain('date: .commit.author.date');
  });

  it('keeps only later single-parent commits, with files from their commit reads', async () => {
    const gh = fakeGh();
    const facts = await fetchPullRequestSettlementFacts('eltmon/overdeck', 42, SINCE, gh);
    expect(facts.commits).toEqual([
      { sha: 'later', authoredAt: '2026-11-13T21:05:00Z', files: ['src/a.ts'] },
      { sha: 'later2', authoredAt: '2026-11-13T21:07:00Z', files: ['src/b.ts', 'src/c.ts'] },
    ]);
    const reads = gh.mock.calls.map(([args]) => (args as string[]).find((arg) => arg.startsWith('repos/')));
    expect(reads).not.toContain('repos/eltmon/overdeck/commits/merge');
    expect(reads).not.toContain('repos/eltmon/overdeck/commits/earlier');
  });

  it('gives files: null for a commit whose read failed, and keeps the others', async () => {
    const facts = await fetchPullRequestSettlementFacts('eltmon/overdeck', 42, SINCE, fakeGh({
      '/commits/later2': async () => { throw new Error('gh: 502'); },
    }));
    expect(facts.commits).toEqual([
      { sha: 'later', authoredAt: '2026-11-13T21:05:00Z', files: ['src/a.ts'] },
      { sha: 'later2', authoredAt: '2026-11-13T21:07:00Z', files: null },
    ]);
  });

  it.each(['/pulls/42/commits', '/pulls/42/comments', '/commits/later2'])('passes on a read of %s that GitHub did not answer (PAN-7422)', async (path) => {
    const offline = new Error('Command failed: gh api\nerror connecting to api.github.com\ncheck your internet connection');
    await expect(fetchPullRequestSettlementFacts('eltmon/overdeck', 42, SINCE, fakeGh({
      [path]: async () => { throw offline; },
    }))).rejects.toBe(offline);
  });

  it('leaves out CodeRabbit self-replies', async () => {
    const facts = await fetchPullRequestSettlementFacts('eltmon/overdeck', 42, SINCE, fakeGh());
    expect(facts.repliedThreadIds).toEqual([11]);
  });

  it('gives repliedThreadIds: null when the comments read fails, while commits still return', async () => {
    const facts = await fetchPullRequestSettlementFacts('eltmon/overdeck', 42, SINCE, fakeGh({
      '/pulls/42/comments': async () => { throw new Error('gh: 502'); },
    }));
    expect(facts.repliedThreadIds).toBeNull();
    expect(facts.commits).toHaveLength(2);
  });

  it('gives commits: null when the commit list read fails', async () => {
    const facts = await fetchPullRequestSettlementFacts('eltmon/overdeck', 42, SINCE, fakeGh({
      '/pulls/42/commits': async () => { throw new Error('gh: 502'); },
    }));
    expect(facts.commits).toBeNull();
    expect(facts.repliedThreadIds).toEqual([11]);
  });
});

describe('fetchCodeRabbitHeadStatus (PAN-6464)', () => {
  const statusGh = (body: string): GhRunner => vi.fn(async () => body);

  it('reads pending while CodeRabbit is still reviewing', async () => {
    const gh = statusGh(JSON.stringify({ state: 'pending', description: 'Review in progress' }));
    await expect(fetchCodeRabbitHeadStatus('eltmon/overdeck', 'a'.repeat(40), gh)).resolves.toBe('pending');
  });

  it('reads completed from "Review completed"', async () => {
    const gh = statusGh(JSON.stringify({ state: 'success', description: 'Review completed' }));
    await expect(fetchCodeRabbitHeadStatus('eltmon/overdeck', 'a'.repeat(40), gh)).resolves.toBe('completed');
  });

  it('reads not-reviewed from a rate-limited success', async () => {
    const gh = statusGh(JSON.stringify({ state: 'success', description: 'Review rate limited' }));
    await expect(fetchCodeRabbitHeadStatus('eltmon/overdeck', 'a'.repeat(40), gh)).resolves.toBe('not-reviewed');
  });

  it('reads not-reviewed from a skipped success', async () => {
    const gh = statusGh(JSON.stringify({ state: 'success', description: 'Review skipped: 153 files exceed the limit of 100' }));
    await expect(fetchCodeRabbitHeadStatus('eltmon/overdeck', 'a'.repeat(40), gh)).resolves.toBe('not-reviewed');
  });

  it('reads absent when the head has no CodeRabbit status at all', async () => {
    const gh = statusGh('');
    await expect(fetchCodeRabbitHeadStatus('eltmon/overdeck', 'a'.repeat(40), gh)).resolves.toBe('absent');
  });
});

describe('fetchCodeRabbitHeadThreads (PAN-6464)', () => {
  const HEAD = 'a'.repeat(40);
  const OTHER_HEAD = 'b'.repeat(40);

  it('keeps a top-level CodeRabbit thread on this head, and filters by the jq query', async () => {
    const gh = vi.fn(async () => JSON.stringify({
      id: 10, body: 'Unused import.', path: 'src/a.ts', line: 7, html_url: 'https://github.com/x/10',
    }));
    const threads = await fetchCodeRabbitHeadThreads('eltmon/overdeck', 42, HEAD, gh);
    expect(threads).toEqual([{ id: 10, path: 'src/a.ts', line: 7, title: 'Unused import.', url: 'https://github.com/x/10' }]);
    const call = gh.mock.calls[0][0] as string[];
    const jq = call[call.indexOf('--jq') + 1];
    expect(jq).toContain('.user.login == "coderabbitai[bot]"');
    expect(jq).toContain('.in_reply_to_id == null');
    expect(jq).toContain(`.original_commit_id == "${HEAD}"`);
  });

  it('leaves out a reply and another head\'s thread (simulating gh\'s own select)', async () => {
    const allRows = [
      { id: 10, in_reply_to_id: null, login: 'coderabbitai[bot]', original_commit_id: HEAD, body: 'A finding.', html_url: 'https://github.com/x/10' },
      { id: 11, in_reply_to_id: 10, login: 'coderabbitai[bot]', original_commit_id: HEAD, body: 'A reply.', html_url: 'https://github.com/x/11' },
      { id: 12, in_reply_to_id: null, login: 'coderabbitai[bot]', original_commit_id: OTHER_HEAD, body: 'Another head.', html_url: 'https://github.com/x/12' },
    ];
    const gh: GhRunner = vi.fn(async (args: string[]) => {
      const jq = args[args.indexOf('--jq') + 1];
      const wantedCommit = /original_commit_id == "([0-9a-f]{40})"/.exec(jq)![1];
      return allRows
        .filter((row) => row.login === 'coderabbitai[bot]' && row.in_reply_to_id === null && row.original_commit_id === wantedCommit)
        .map(({ id, body, html_url }) => JSON.stringify({ id, body, html_url }))
        .join('\n');
    });
    const threads = await fetchCodeRabbitHeadThreads('eltmon/overdeck', 42, HEAD, gh);
    expect(threads).toEqual([{ id: 10, title: 'A finding.', url: 'https://github.com/x/10' }]);
  });

  it('rejects when the read fails, leaving the decision to the caller', async () => {
    const gh: GhRunner = vi.fn(async () => { throw new Error('gh: 502'); });
    await expect(fetchCodeRabbitHeadThreads('eltmon/overdeck', 42, HEAD, gh)).rejects.toThrow('gh: 502');
  });
});
