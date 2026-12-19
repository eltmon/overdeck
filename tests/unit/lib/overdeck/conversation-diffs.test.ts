import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConversationChanges } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const projectsMocks = vi.hoisted(() => ({ findProjectByPath: vi.fn() }));
vi.mock('../../../../src/lib/projects.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../src/lib/projects.js')>('../../../../src/lib/projects.js');
  return { ...actual, findProjectByPath: projectsMocks.findProjectByPath };
});

let testRoot: string;
let testHome: string;

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
    },
  });
}

function gitAt(cwd: string, args: string[], isoDate: string): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: isoDate,
      GIT_COMMITTER_DATE: isoDate,
    },
  });
}

function createRepo(name: string, relativePath: string, content: string): string {
  const repo = join(testRoot, name);
  const filePath = join(repo, relativePath);
  mkdirSync(join(filePath, '..'), { recursive: true });
  git(repo, ['init', '--quiet']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test User']);
  writeFileSync(filePath, content);
  git(repo, ['add', relativePath]);
  git(repo, ['commit', '--quiet', '-m', 'initial']);
  return repo;
}

/** PAN-5418: the real HEAD sha, so an attributed commit fixture resolves (D4 skips unresolvable shas). */
function headSha(repo: string): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf-8' }).trim();
}

/** PAN-5408: a minimal ConversationChanges fixture for getConversationDiffFull's conversationChanges dep. */
function changesFor(
  repoRoot: string,
  uncommittedPaths: string[],
  committedPaths: string[] = [],
  sha: string = 'f'.repeat(40),
): ConversationChanges {
  const commits = committedPaths.length > 0
    ? [{
        sha,
        shortSha: sha.slice(0, 7),
        subject: 's',
        authoredAt: new Date().toISOString(),
        pushed: false,
        attribution: 'trailer' as const,
        files: committedPaths.map((p) => ({ path: p, status: 'A' as const, additions: 1, deletions: 0 })),
      }]
    : [];
  const uncommitted = uncommittedPaths.map((path) => ({
    path,
    status: 'M' as const,
    additions: 1,
    deletions: 0,
    attribution: 'file' as const,
    turnIds: [],
  }));
  return {
    conversation: 'test',
    repoRoot,
    rootId: null,
    branch: null,
    scope: 'conversation',
    uncommitted,
    commits,
    totals: { files: 0, additions: 0, deletions: 0, commitsPushed: 0, commitsLocal: 0, uncommittedFiles: 0 },
  };
}

beforeEach(() => {
  testRoot = mkdtempSync(join(tmpdir(), 'pan-2844-conversation-diffs-'));
  testHome = join(testRoot, 'home');
  mkdirSync(testHome, { recursive: true });
  process.env.OVERDECK_HOME = testHome;
  projectsMocks.findProjectByPath.mockReset();
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../../../../src/lib/overdeck/infra.js');
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(testRoot, { recursive: true, force: true });
});

const FUTURE_DATE = new Date(Date.now() + 86_400_000).toISOString();

describe('getConversationDiffTurn', () => {
  it('returns the patch for a tracked edit in a different repository than the conversation cwd', async () => {
    const cwdRepo = createRepo('cwd-repo', 'README.md', 'cwd repo\n');
    const cwdFile = join(cwdRepo, 'README.md');
    const externalRepo = createRepo('state-repo', 'drafts/pan-2842.md', '# Draft\n');
    const externalFile = join(externalRepo, 'drafts/pan-2842.md');
    const sessionFile = join(testRoot, 'session.jsonl');
    writeFileSync(sessionFile, '');

    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    const { getConversationDiffFull, getConversationDiffTurn } = await import(
      '../../../../src/lib/overdeck/conversation-diffs.js'
    );
    createConversation({ name: 'cross-repo', tmuxSession: 'conv-cross-repo', cwd: cwdRepo });
    writeFileSync(cwdFile, 'cwd repo\nlocal change\n');
    writeFileSync(externalFile, '# Draft\n\nExternal change\n');

    const deps = {
      resolveSessionFile: async () => sessionFile,
      getCachedMessages: async () => ({
        messages: [{ role: 'assistant' as const, id: 'assistant-1', createdAt: new Date().toISOString() }],
        fileEditsByAssistantId: new Map([
          ['assistant-1', [{ filePath: cwdFile }, { filePath: externalFile }]],
        ]),
      }),
    };
    const result = await getConversationDiffTurn(
      'cross-repo',
      'conv-turn-assistant-1',
      'drafts/pan-2842.md',
      deps,
    );

    expect(result.status).toBeUndefined();
    expect(result.body).toMatchObject({ turnId: 'conv-turn-assistant-1' });
    const diff = (result.body as { diff: string }).diff;
    expect(diff).toContain('diff --git a/drafts/pan-2842.md b/drafts/pan-2842.md');
    expect(diff).toContain('+External change');

    const combinedResult = await getConversationDiffTurn(
      'cross-repo',
      'conv-turn-assistant-1',
      undefined,
      deps,
    );
    const combinedDiff = (combinedResult.body as { diff: string }).diff;
    expect(combinedDiff).toContain('diff --git a/README.md b/README.md');
    expect(combinedDiff).toContain('diff --git a/drafts/pan-2842.md b/drafts/pan-2842.md');

    const fullResult = await getConversationDiffFull('cross-repo', undefined, {
      ...deps,
      conversationChanges: async () => changesFor(cwdRepo, ['README.md']),
    });
    const fullDiff = (fullResult.body as { diff: string }).diff;
    expect(fullDiff).toContain('diff --git a/README.md b/README.md');
    expect(fullDiff).toContain('diff --git a/drafts/pan-2842.md b/drafts/pan-2842.md');
    expect(fullDiff).toContain('+External change');
    const fullFiles = (fullResult.body as { files: Array<{ path: string }> }).files;
    expect(fullFiles.map((f) => f.path)).toContain('drafts/pan-2842.md');
  });

  it('getConversationDiffTurn returns the patch when the conversation cwd is a subdirectory of the repository', async () => {
    const repo = createRepo('subdir-repo', 'README.md', 'subdir repo\n');
    const subdir = join(repo, 'sub');
    mkdirSync(subdir, { recursive: true });
    const sessionFile = join(testRoot, 'session-subdir.jsonl');
    writeFileSync(sessionFile, '');

    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    const { getConversationDiffTurn } = await import('../../../../src/lib/overdeck/conversation-diffs.js');
    createConversation({ name: 'subdir-cwd', tmuxSession: 'conv-subdir-cwd', cwd: subdir });
    writeFileSync(join(repo, 'README.md'), 'subdir repo\nworking-tree change\n');

    const deps = {
      resolveSessionFile: async () => sessionFile,
      getCachedMessages: async () => ({ messages: [], workLog: [], fileEditsByAssistantId: new Map() }),
    };
    const result = await getConversationDiffTurn('subdir-cwd', 'conv-turn-assistant-1', undefined, deps);

    expect(result.status).toBeUndefined();
    const diff = (result.body as { diff: string }).diff;
    expect(diff).toContain('README.md');
    expect(diff).toContain('+working-tree change');
  });
});

describe('getConversationDiffVsMain', () => {
  beforeEach(() => {
    projectsMocks.findProjectByPath.mockReturnValue({ workspace: { default_branch: 'trunk' } });
  });

  function createBranchedRepo(name: string): string {
    const repo = join(testRoot, name);
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '--quiet']);
    git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/trunk']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '--quiet', '-m', 'initial']);
    git(repo, ['checkout', '--quiet', '-b', 'feature']);
    writeFileSync(join(repo, 'b.txt'), 'b\n');
    git(repo, ['add', 'b.txt']);
    git(repo, ['commit', '--quiet', '-m', 'add b.txt']);
    return repo;
  }

  it('returns baseBranch, baseRef, and the feature-branch files, with no turnId key', async () => {
    const repo = createBranchedRepo('vs-main-repo');
    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    const { getConversationDiffVsMain } = await import('../../../../src/lib/overdeck/conversation-diffs.js');
    createConversation({ name: 'vs-main-conv', tmuxSession: 'conv-vs-main-conv', cwd: repo });

    const result = await getConversationDiffVsMain('vs-main-conv', undefined);

    expect(result.status).toBeUndefined();
    expect(result.body).toMatchObject({ repoRoot: repo, baseBranch: 'trunk', baseRef: 'trunk' });
    expect((result.body as { files: Array<{ path: string }> }).files.map((f) => f.path)).toEqual(['b.txt']);
    expect(result.body).not.toHaveProperty('turnId');
  });

  it('includes a scoped diff when fileFilter is given', async () => {
    const repo = createBranchedRepo('vs-main-repo-filter');
    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    const { getConversationDiffVsMain } = await import('../../../../src/lib/overdeck/conversation-diffs.js');
    createConversation({ name: 'vs-main-conv-filter', tmuxSession: 'conv-vs-main-conv-filter', cwd: repo });

    const result = await getConversationDiffVsMain('vs-main-conv-filter', 'b.txt');

    expect((result.body as { diff: string }).diff).toContain('+++ b/b.txt');
  });

  it('resolves repoRoot to the repository top level when the conversation cwd is a subdirectory', async () => {
    const repo = createBranchedRepo('vs-main-repo-subdir');
    const subdir = join(repo, 'nested');
    mkdirSync(subdir, { recursive: true });
    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    const { getConversationDiffVsMain } = await import('../../../../src/lib/overdeck/conversation-diffs.js');
    createConversation({ name: 'vs-main-conv-subdir', tmuxSession: 'conv-vs-main-conv-subdir', cwd: subdir });

    const result = await getConversationDiffVsMain('vs-main-conv-subdir', undefined);

    expect((result.body as { repoRoot: string }).repoRoot).toBe(repo);
  });

  it('returns a null repoRoot/baseRef and no files when the cwd is not a repository', async () => {
    const plainDir = join(testRoot, 'not-a-repo');
    mkdirSync(plainDir, { recursive: true });
    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    const { getConversationDiffVsMain } = await import('../../../../src/lib/overdeck/conversation-diffs.js');
    createConversation({ name: 'vs-main-conv-not-repo', tmuxSession: 'conv-vs-main-conv-not-repo', cwd: plainDir });

    const result = await getConversationDiffVsMain('vs-main-conv-not-repo', undefined);

    expect(result.body).toMatchObject({ repoRoot: null, baseRef: null, files: [] });
  });

  it('returns 404 for an unknown conversation name', async () => {
    const { getConversationDiffVsMain } = await import('../../../../src/lib/overdeck/conversation-diffs.js');

    const result = await getConversationDiffVsMain('does-not-exist', undefined);

    expect(result.status).toBe(404);
  });
});

describe('getConversationDiffFull (PAN-5408: attributed files only)', () => {
  it('lists only attributed files: an unattributed uncommitted edit is left out', async () => {
    const repo = createRepo('full-files-repo', 'a.txt', 'a\n');
    const sessionFile = join(testRoot, 'session-full.jsonl');
    writeFileSync(sessionFile, '');

    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    const { getConversationDiffFull } = await import('../../../../src/lib/overdeck/conversation-diffs.js');
    createConversation({ name: 'full-files', tmuxSession: 'conv-full-files', cwd: repo });

    writeFileSync(join(repo, 'a.txt'), 'a\nuncommitted\n');
    writeFileSync(join(repo, 'c.txt'), 'c\n');
    git(repo, ['add', 'c.txt']);
    gitAt(repo, ['commit', '--quiet', '-m', 'add c.txt'], FUTURE_DATE);

    const deps = {
      resolveSessionFile: async () => sessionFile,
      getCachedMessages: async () => ({ messages: [], fileEditsByAssistantId: new Map() }),
      conversationChanges: async () => changesFor(repo, [], ['c.txt'], headSha(repo)),
    };

    const resultFull = await getConversationDiffFull('full-files', undefined, deps);

    const files = (resultFull.body as { files: Array<{ path: string }> }).files;
    expect(files.map((f) => f.path)).toEqual(['c.txt']);
    const diff = (resultFull.body as { diff: string }).diff;
    expect(diff).toContain('c.txt');
    expect(diff).not.toContain('a.txt');
  });

  it('scopes the diff to fileFilter while files still lists every changed path', async () => {
    const repo = createRepo('full-files-repo-filter', 'a.txt', 'a\n');
    const sessionFile = join(testRoot, 'session-full-filter.jsonl');
    writeFileSync(sessionFile, '');

    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    const { getConversationDiffFull } = await import('../../../../src/lib/overdeck/conversation-diffs.js');
    createConversation({ name: 'full-files-filter', tmuxSession: 'conv-full-files-filter', cwd: repo });

    writeFileSync(join(repo, 'a.txt'), 'a\nuncommitted\n');
    writeFileSync(join(repo, 'c.txt'), 'c\n');
    git(repo, ['add', 'c.txt']);
    gitAt(repo, ['commit', '--quiet', '-m', 'add c.txt'], FUTURE_DATE);

    const deps = {
      resolveSessionFile: async () => sessionFile,
      getCachedMessages: async () => ({ messages: [], fileEditsByAssistantId: new Map() }),
      conversationChanges: async () => changesFor(repo, ['a.txt'], ['c.txt'], headSha(repo)),
    };

    const resultFiltered = await getConversationDiffFull('full-files-filter', 'a.txt', deps);

    const diff = (resultFiltered.body as { diff: string }).diff;
    expect(diff).toContain('a.txt');
    expect(diff).not.toContain('c.txt');
    const files = (resultFiltered.body as { files: Array<{ path: string }> }).files;
    expect(files.map((f) => f.path)).toEqual(['a.txt', 'c.txt']);

    const emptyFilterResult = await getConversationDiffFull('full-files-filter', 'zzz.txt', deps);
    expect((emptyFilterResult.body as { diff: string }).diff).toBe('');
  });
});

describe('ignoreWhitespace in the conversation diff views (PAN-4503)', () => {
  const emptyDeps = (sessionFile: string, repo: string) => ({
    resolveSessionFile: async () => sessionFile,
    getCachedMessages: async () => ({ messages: [] }),
    conversationChanges: async () => changesFor(repo, ['a.js', 'b.txt']),
  });

  async function createReindentConversation(name: string): Promise<{ sessionFile: string; repo: string }> {
    const repo = createRepo(`${name}-repo`, 'a.js', 'if (x) {\nfoo()\n}\n');
    writeFileSync(join(repo, 'b.txt'), 'hi\n');
    git(repo, ['add', 'b.txt']);
    git(repo, ['commit', '--quiet', '-m', 'add b']);
    const sessionFile = join(testRoot, `${name}.jsonl`);
    writeFileSync(sessionFile, '');

    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    createConversation({ name, tmuxSession: `conv-${name}`, cwd: repo });
    writeFileSync(join(repo, 'a.js'), 'if (x) {\n    foo()\n}\n');
    writeFileSync(join(repo, 'b.txt'), 'hi\nthere\n');
    return { sessionFile, repo };
  }

  it('drops the re-indent-only file from the all-turns and vs-main patches', async () => {
    const { sessionFile, repo } = await createReindentConversation('ws-fns');
    const { getConversationDiffFull, getConversationDiffTurn } = await import(
      '../../../../src/lib/overdeck/conversation-diffs.js'
    );
    const deps = emptyDeps(sessionFile, repo);

    const ignored = (await getConversationDiffFull('ws-fns', undefined, deps, { ignoreWhitespace: true })).body as { diff: string };
    expect(ignored.diff).toContain('b.txt');
    expect(ignored.diff).not.toContain('a.js');

    const plain = (await getConversationDiffFull('ws-fns', undefined, deps)).body as { diff: string };
    expect(plain.diff).toContain('b.txt');
    expect(plain.diff).toContain('a.js');

    const turn = (await getConversationDiffTurn('ws-fns', 'vs-main', undefined, deps, { ignoreWhitespace: true }))
      .body as { diff: string };
    expect(turn.diff).toContain('b.txt');
    expect(turn.diff).not.toContain('a.js');
  });

  it('serves /diffs/full?ignoreWhitespace=1 without the re-indent-only file', async () => {
    const { repo } = await createReindentConversation('ws-route');
    gitAt(repo, ['commit', '--quiet', '-am', 'reindent', '-m', 'Overdeck-Conversation: conv-ws-route'], FUTURE_DATE);
    const { conversationDiffRoutes } = await import(
      '../../../../src/dashboard/server/routes/conversation-diffs.js'
    );
    const request = HttpServerRequest.fromWeb(
      new Request('http://overdeck.localhost/api/conversations/ws-route/diffs/full?ignoreWhitespace=1'),
    );
    const response = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(HttpRouter.toHttpEffect(conversationDiffRoutes), (app) =>
          Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
        ),
      ),
    );
    expect(response.status).toBe(200);
    const responseBody = response.body as { body?: Uint8Array } | null;
    const body = JSON.parse(new TextDecoder().decode(responseBody?.body)) as { diff: string };
    expect(body.diff).toContain('b.txt');
    expect(body.diff).not.toContain('a.js');
  });
});

describe('getConversationDiffs resolves the conv-<name> session id (PAN-6704)', () => {
  it('serves the same body for the session id as for the bare name, and 404s an unknown session id', async () => {
    const cwd = join(testRoot, 'pan6704-repo');
    mkdirSync(cwd, { recursive: true });
    const sessionFile = join(testRoot, 'pan6704-session.jsonl');
    writeFileSync(sessionFile, '');

    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    const { getConversationDiffs } = await import('../../../../src/lib/overdeck/conversation-diffs.js');
    createConversation({ name: 'pan6704', tmuxSession: 'conv-pan6704', cwd });

    const deps = {
      resolveSessionFile: async () => sessionFile,
      getCachedMessages: async () => ({ messages: [], workLog: [], fileEditsByAssistantId: new Map() }),
    };

    const bySessionId = await getConversationDiffs('conv-pan6704', deps);
    const byName = await getConversationDiffs('pan6704', deps);

    expect(bySessionId.status).toBeUndefined();
    expect(bySessionId.body).toEqual(byName.body);

    const unknown = await getConversationDiffs('conv-does-not-exist', deps);
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ error: 'Conversation not found' });
  });
});
