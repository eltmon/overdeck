/**
 * PAN-6895: the workspace detail route answers for a workspace where host git is refused (its worktree
 * record is gone), and reports its stashes as unknown. Real git; only the reads outside it are stand-ins.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const project = vi.hoisted(() => ({ path: '' }));
// `projects.ts` fixes the path of its file on import; `folder-git.ts` reads the one written below.
vi.mock('../../../../lib/issue-project-path.js', () => ({ issueProjectPath: () => project.path, issueProjectConfig: () => null }));
vi.mock('../../../../lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/github-quota/run-gh.js')>()),
  runGh: async () => { throw new Error('no gh here'); },
}));
vi.mock('../../services/derived-issue-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/derived-issue-state.js')>()),
  getDerivedIssueState: async () => ({ pr: null }),
}));
vi.mock('../../../../lib/tmux-session-snapshot.js', () => ({ tmuxSessionNameSnapshot: async () => new Set<string>() }));
vi.mock('../../../../lib/workspace/stack-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/workspace/stack-health.js')>()),
  getWorkspaceStackHealth: () => Effect.succeed({ healthy: true, reasons: [] }),
}));

const { _resetStashListCacheForTests } = await import('../../../../lib/stashes.js');
const { insertCostEvent } = await import('../../../../lib/overdeck/cost-sync.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { workspaceDataRouteLayer } = await import('../workspaces/workspace-data.js');

const STASH = 'salvageable:PAN-1:2026-12-19T00:00:00Z:kept';

let root: string;
let checkout: string;
let workspace: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function getWorkspace(issueId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/workspaces/${issueId}`));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(workspaceDataRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ) as Effect.Effect<{ status: number; body: unknown }>);
  const body = (response.body as { body?: Uint8Array } | null)?.body;
  return { status: response.status, body: JSON.parse(body ? new TextDecoder().decode(body) : '{}') };
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  _resetStashListCacheForTests();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6895-')));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  checkout = join(root, 'checkout');
  project.path = checkout;
  git(root, 'init', '-q', '-b', 'main', checkout);
  writeFileSync(join(checkout, 'f.txt'), 'base\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-q', '-m', 'base');
  workspace = join(checkout, 'workspaces', 'feature-pan-1');
  git(checkout, 'worktree', 'add', '-q', '-b', 'feature/pan-1', workspace);
  writeFileSync(join(workspace, 'f.txt'), 'stashed\n');
  git(workspace, 'stash', 'push', '-q', '-m', STASH);
  mkdirSync(join(root, 'home'), { recursive: true });
  writeFileSync(join(root, 'home', 'projects.yaml'), JSON.stringify({ projects: { p: { name: 'p', path: checkout, issue_prefix: 'PAN' } } }));
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('GET /api/workspaces/:issueId and host git (PAN-6895)', () => {
  it('lists the stashes of a workspace with a worktree record', async () => {
    const { status, body } = await getWorkspace('PAN-1');
    expect(status).toBe(200);
    expect(body['salvageableStashes']).toEqual([expect.objectContaining({ message: STASH })]);
  });

  it.each([
    ['lost its gitdir file', 'gitdir'],
    ['is gone', ''],
  ])('answers with unknown stashes when the worktree record %s', async (_name, file) => {
    rmSync(join(checkout, '.git', 'worktrees', 'feature-pan-1', file), { recursive: true });
    const { status, body } = await getWorkspace('PAN-1');
    expect({ status, error: body['error'] }).toEqual({ status: 200, error: undefined });
    expect(body).toMatchObject({ exists: true, issueId: 'PAN-1', path: workspace, salvageableStashes: null });
  });

  it('still fails when git itself fails to list the stashes', async () => {
    git(checkout, 'config', 'core.repositoryFormatVersion', '99');
    const { status, body } = await getWorkspace('PAN-1');
    expect(status).toBe(500);
    expect(body).not.toHaveProperty('salvageableStashes');
  });
});

describe('GET /api/workspaces/:issueId costs (PAN-4544)', () => {
  it("holds the database's total, tokens and stages", async () => {
    const event = {
      ts: '2026-12-01T00:00:00.000Z', input: 100, output: 50, cacheRead: 20, cacheWrite: 10,
      provider: 'anthropic', model: 'claude-test', issueId: 'PAN-1',
    };
    insertCostEvent({ ...event, cost: 1.5, sessionType: 'work', requestId: 'c1' });
    insertCostEvent({ ...event, cost: 2, sessionType: 'review', requestId: 'c2' });

    const { status, body } = await getWorkspace('PAN-1');

    expect(status).toBe(200);
    expect(body['costs']).toMatchObject({
      issueId: 'PAN-1', totalCost: 3.5, totalTokens: 360, inputTokens: 200, outputTokens: 100,
      cacheReadTokens: 40, cacheWriteTokens: 20,
      byModel: { 'claude-test': { cost: 3.5, tokens: 360 } },
      byStage: { work: { cost: 1.5, tokens: 180 }, review: { cost: 2, tokens: 180 } },
    });
  });
});
