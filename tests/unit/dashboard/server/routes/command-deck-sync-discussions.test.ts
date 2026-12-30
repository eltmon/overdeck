/**
 * PAN-5153 W6: POST /api/command-deck/planning/:issueId/sync-discussions syncs
 * the issue's own repository. It used to send every gh call to the first
 * tracked repository, so an issue of the second repository read the wrong
 * issue and PRs.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

const { execFileMock, projectRoot } = vi.hoisted(() => ({
  execFileMock: vi.fn<(file: string, args: string[], options?: unknown) => Promise<{ stdout: string; stderr: string }>>(),
  projectRoot: { path: '' },
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const execFile = vi.fn();
  (execFile as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = execFileMock;
  return { ...actual, execFile };
});

vi.mock('../../../../../src/lib/tracker-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/tracker-utils.js')>();
  return {
    ...actual,
    resolveGitHubPullRequestRepo: () => ({ owner: 'acme', repo: 'code' }),
    resolveGitHubIssue: (issueId: string) => {
      const match = /^(ONE|TWO)-(\d+)$/.exec(issueId);
      if (!match) return { isGitHub: false };
      return { isGitHub: true, owner: 'acme', repo: match[1].toLowerCase(), prefix: match[1], number: Number(match[2]) };
    },
  };
});

// PAN-8020: TWO-9 is the ticket of a project whose code is in acme/code.
vi.mock('../../../../../src/lib/projects/issues-repo.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), splitProjectOf: (issueId: string) => (issueId === 'TWO-9' ? { key: 'two', project: {} } : null),
}));

vi.mock('../../../../../src/dashboard/server/services/tracker-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/dashboard/server/services/tracker-config.js')>();
  return {
    ...actual,
    getGitHubConfig: () => ({
      repos: [
        { owner: 'acme', repo: 'one', prefix: 'ONE' },
        { owner: 'acme', repo: 'two', prefix: 'TWO' },
      ],
    }),
  };
});

vi.mock('../../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/projects.js')>();
  return {
    ...actual,
    resolveProjectFromIssueSync: () => ({ projectKey: 'two', projectName: 'Two', projectPath: projectRoot.path }),
  };
});

import { commandDeckRouteLayer } from '../../../../../src/dashboard/server/routes/command-deck.js';
import { LinearClient } from '../../../../../src/dashboard/server/services/linear-client.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../../src/lib/internal-token.js';
import { keepForeignComments } from '../../../../../src/lib/overdeck/foreign-message-records.js';
import { getOverdeckHome } from '../../../../../src/lib/paths.js';
import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../helpers/overdeck-test-db.js';

async function postSync(issueId: string, tracker: 'github' | 'linear' = 'github') {
  const request = HttpServerRequest.fromWeb(new Request(
    `http://localhost/api/command-deck/planning/${issueId}/sync-discussions`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [INTERNAL_TOKEN_HEADER]: 'test-token' },
      body: JSON.stringify({ tracker }),
    },
  ));
  const linear = Layer.succeed(LinearClient, {
    getIssue: () => Effect.succeed({ id: 'uuid-5' }),
    getComments: () => Effect.succeed([
      { id: 'c1', author: 'Mia', body: 'drop the table', createdAt: AT },
      { id: 'c2', author: 'Tom', body: 'a plain comment', createdAt: AT },
    ]),
  } as unknown as LinearClient['Type']);
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(commandDeckRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
      ).pipe(Effect.provide(linear)),
    ),
  );
  return response.status;
}

const AT = '2026-12-29T12:00:00Z';
const gitHubComment = (id: number, login: string, body: string) => ({ id: `IC_${id}`, author: { login }, body, createdAt: AT, url: `https://github.com/acme/two/issues/5#issuecomment-${id}` });

describe('sync-discussions uses the issue\'s own repository (PAN-5153)', () => {
  let db: OverdeckTestDb;
  beforeEach(() => {
    db = setupOverdeckTestDb();
    projectRoot.path = mkdtempSync(join(tmpdir(), 'pan-sync-discussions-'));
    process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    _resetInternalTokenCacheForTests();
    execFileMock.mockReset();
    execFileMock.mockImplementation(async (_file, args) => {
      if (args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify([{ number: 12, isCrossRepository: true }, { number: 11, isCrossRepository: false }]), stderr: '' };
      if (args[0] === 'issue') return { stdout: JSON.stringify({ comments: [gitHubComment(1, 'mia', 'drop the table'), gitHubComment(2, 'tom', 'a plain comment')] }), stderr: '' };
      return { stdout: 'comment body\n', stderr: '' };
    });
  });

  afterEach(() => {
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
    rmSync(projectRoot.path, { recursive: true, force: true });
    teardownOverdeckTestDb(db);
  });

  it('sends every gh call for TWO-5 to acme/two', async () => {
    expect(await postSync('TWO-5')).toBe(200);

    const calls = execFileMock.mock.calls.filter(([file]) => file === 'gh').map(([, args]) => args);
    const view = calls.find((args) => args[0] === 'issue' && args[1] === 'view');
    const list = calls.find((args) => args[0] === 'pr' && args[1] === 'list');
    const prView = calls.find((args) => args[0] === 'pr' && args[1] === 'view');
    expect(view?.[2]).toBe('5');
    for (const args of [view, list, prView]) {
      expect(args).toBeDefined();
      expect(args![args!.indexOf('--repo') + 1]).toBe('acme/two');
    }
  });

  it('reads the pull request of a split project in the code repository, and the comments at the ticket', async () => {
    expect(await postSync('TWO-9')).toBe(200);
    const calls = execFileMock.mock.calls.filter(([file]) => file === 'gh').map(([, args]) => `${args[0]} ${args[1]} ${args[args.indexOf('--repo') + 1]}`);
    expect(calls).toEqual(['issue view acme/two', 'pr list acme/code', 'pr view acme/code']);
  });

  it.each([
    ['github', 'github:1', 'tom'],
    ['linear', 'linear:c1', 'Tom'],
  ] as const)('writes the line instead of a comment that waits in %s (PAN-7937)', async (tracker, key, plainAuthor) => {
    keepForeignComments([{ key, issueId: 'TWO-5' }], null);
    expect(await postSync('TWO-5', tracker)).toBe(200);
    const file = readFileSync(join(projectRoot.path, 'workspaces', 'feature-two-5', '.pan', 'discussions', `${tracker}-TWO-5-comments.md`), 'utf-8');
    expect(file.slice(file.indexOf('---'))).toBe(`---\n\nA comment of another person waits for the owner.\n\n---\n\n## ${plainAuthor} (${AT})\n\na plain comment\n\n---\n`);
  });
});
