import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import type { OrderBook } from '@overdeck/contracts';

import type { MergeSet } from '../../../../lib/merge-set.js';
import type { LoadedPr } from '../../../../lib/overdeck/gitlab-mr-listing.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import type { ResolvedIssueMember } from '../../../../lib/workspace-manager/issue-members.js';
import type { DashboardCredential } from '../dashboard-auth.js';
import { createIssueMembersRouteLayer, type IssueMembersRouteDeps } from '../issue-members.js';
import { createReleaseEvidenceCache } from '../../../../lib/orders/release-evidence-cache.js';
import type { OrderIssueState } from '../../../../lib/orders/types.js';
import { compareMemberCheckout, currentBookReleases, MEMBER_PR_READ_TIMEOUT_MS, type BookReleaseDeps, type MemberStatusReaders } from '../issue-members-status.js';

const operator: DashboardCredential = { kind: 'internal-token' };
const LIBRARY_24 = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };
const LIBRARY_25 = { project: 'library', issue: 'LIB-8', tag: 'v2.5.0' };
const LIBRARY_26 = { project: 'library', issue: 'LIB-9', tag: 'v2.6.0' };

function config(key: string, path: string): ProjectConfig {
  return { name: key, path } as ProjectConfig;
}

function member(key: string, isHome: boolean, checkout: string, extra: Partial<ResolvedIssueMember['entry']> = {}): ResolvedIssueMember {
  return {
    key,
    isHome,
    config: config(key, checkout),
    checkout,
    entry: { key, repository: `github:acme/${key}`, defaultBranch: 'main', targetBranch: 'main', state: 'ready', ...extra },
  };
}

function pr(number: number, extra: Partial<LoadedPr> = {}): LoadedPr {
  return { url: `https://github.com/acme/x/pull/${number}`, number, reviewState: 'none', checks: 'green', mergeable: true, merged: false, ...extra };
}

function readers(overrides: Partial<MemberStatusReaders> = {}): MemberStatusReaders & { compare: ReturnType<typeof vi.fn> } {
  return {
    compare: vi.fn(async () => ({ base: 'b', head: 'h', files: 0, additions: 0, deletions: 0 })),
    memberPrFacts: async (_issueId, members) => members.map((m) => ({ key: m.key, pr: null })),
    bookReleases: () => [],
    planReleases: () => ({ waits: [], pinned: new Set<string>() }),
    releaseState: () => undefined,
    ...overrides,
  } as MemberStatusReaders & { compare: ReturnType<typeof vi.fn> };
}

function deps(members: ResolvedIssueMember[], overrides: Partial<IssueMembersRouteDeps> = {}): IssueMembersRouteDeps {
  const home = members.find((m) => m.isHome)!;
  return {
    credential: (request) => {
      const raw = request.headers['x-test-credential'];
      return typeof raw === 'string' ? JSON.parse(raw) as DashboardCredential : null;
    },
    rejectMutation: () => null,
    projectConfig: (key) => members.find((m) => m.key === key)?.config ?? null,
    resolveHome: () => ({ key: home.key, config: home.config }),
    resolveMembers: (issueId) => (issueId === 'SVC-42' ? members : null),
    mergeSet: () => null,
    readHead: async (_issueId, key) => `head-${key}`,
    attach: vi.fn(async () => ({ issueId: 'SVC-42', home: home.key, dryRun: false, members: [], steps: [] })),
    adopt: vi.fn(async () => ({ issueId: 'SVC-42', home: home.key, dryRun: false, members: [], steps: [] })),
    detach: vi.fn(async () => ({ issueId: 'SVC-42', home: home.key, removed: 'deploy', steps: [] })),
    callerIssue: () => null,
    conversationProject: () => null,
    bookMemberKeys: () => new Set(),
    status: readers(),
    ...overrides,
  };
}

async function call(routeDeps: IssueMembersRouteDeps, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-test-credential': JSON.stringify(operator) };
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(createIssueMembersRouteLayer(routeDeps)), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, any> };
}

// ─── Real git: an origin, a registered clone and a feature branch per member ──

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function commitFiles(cwd: string, files: Record<string, string>, message: string): string {
  for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content);
  git(cwd, ['add', '.']);
  git(cwd, ['commit', '-q', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

/**
 * A registered checkout whose `origin/<target>` moved on after the feature
 * branch left it, so a two-dot diff would also count the target's new file.
 */
function memberRepo(root: string, key: string, target: string, changes: Record<string, string>): { checkout: string; head: string } {
  const origin = join(root, `${key}-origin.git`);
  const checkout = join(root, key);
  mkdirSync(origin, { recursive: true });
  git(origin, ['init', '-q', '--bare', '-b', 'main']);
  git(root, ['clone', '-q', origin, checkout]);
  git(checkout, ['symbolic-ref', 'HEAD', `refs/heads/${target}`]);
  commitFiles(checkout, { 'readme.txt': 'base\n', 'shared.txt': 'one\ntwo\n' }, 'base');
  git(checkout, ['push', '-q', 'origin', target]);
  git(checkout, ['checkout', '-q', '-b', 'feature/svc-42']);
  const head = commitFiles(checkout, changes, 'feature work');
  git(checkout, ['checkout', '-q', target]);
  commitFiles(checkout, { 'target-only.txt': 'moved on\n' }, 'target moves on');
  git(checkout, ['push', '-q', 'origin', target]);
  return { checkout, head };
}

describe('GET /api/issues/:id/members status (PAN-6944)', () => {
  let root: string;
  let previousHome: string | undefined;

  beforeAll(() => {
    previousHome = process.env.OVERDECK_HOME;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6944-members-')));
    process.env.OVERDECK_HOME = join(root, 'home');
    mkdirSync(process.env.OVERDECK_HOME, { recursive: true });
  });

  afterAll(async () => {
    const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
    closeOverdeckDatabase();
    if (previousHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('target-specific diffs', async () => {
    const service = memberRepo(root, 'service', 'main', {
      'a.ts': 'a1\na2\n',
      'b.ts': 'b1\n',
      'shared.txt': 'one\n',
    });
    const deploy = memberRepo(root, 'deploy', 'release', { 'deploy.yaml': 'x: 1\ny: 2\nz: 3\n' });
    const members = [member('service', true, service.checkout), member('deploy', false, deploy.checkout, { targetBranch: 'release' })];
    const roots = { containing: [root], exact: [] };
    const routeDeps = deps(members, {
      readHead: async (_issueId, key) => (key === 'service' ? service.head : deploy.head),
      status: readers({ compare: (repo, base, head) => compareMemberCheckout(repo, base, head, roots) }),
    });

    const get = await call(routeDeps, 'GET', '/api/issues/SVC-42/members');
    expect(get.status).toBe(200);
    const [serviceRow, deployRow] = get.body.members;
    // Three-dot against each member's own target: the target's later file is not counted.
    expect(serviceRow).toMatchObject({ key: 'service', repo: service.checkout, comparison: { files: 3, additions: 3, deletions: 1, head: service.head } });
    expect(deployRow).toMatchObject({ key: 'deploy', repo: deploy.checkout, comparison: { files: 1, additions: 3, deletions: 0, head: deploy.head } });

    // A repository outside the allowed roots reads as no comparison, never an error.
    expect(await compareMemberCheckout(deploy.checkout, 'origin/release', deploy.head, { containing: [join(root, 'elsewhere')], exact: [] })).toBeNull();
  }, 60_000);

  it('returns a release wait blocker and a different kind for a remote read failure', async () => {
    const members = [member('service', true, '/repos/service'), member('deploy', false, '/repos/deploy')];
    const states = new Map<string, { state: 'error'; reason: string } | { state: 'refused'; reason: string }>([
      ['v2.5.0', { state: 'error', reason: 'git ls-remote failed: could not resolve host' }],
      ['v2.6.0', { state: 'refused', reason: 'the tag does not contain the producer merge' }],
    ]);
    const routeDeps = deps(members, {
      status: readers({
        bookReleases: () => [{ prereq: LIBRARY_24, state: { state: 'waiting', reason: 'no tag yet' } }],
        planReleases: () => ({
          waits: [
            { repo: 'deploy', releasePrereqs: [LIBRARY_25, LIBRARY_26] },
            { repo: 'service', releasePrereqs: [LIBRARY_24] },
            { repo: 'service', releasePrereqs: [LIBRARY_26] },
          ],
          // service's wait on v2.6.0 is pinned by a receipt; deploy's is not.
          pinned: new Set(['library:LIB-9:v2.6.0']),
        }),
        releaseState: (prereq) => states.get(prereq.tag),
      }),
    });

    const { status, body } = await call(routeDeps, 'GET', '/api/issues/SVC-42/members');
    expect(status).toBe(200);
    expect(body.blockers).toEqual([{ kind: 'release-wait', message: 'Waiting for library tag v2.4.0' }]);
    const deploy = body.members.find((row: { key: string }) => row.key === 'deploy');
    const service = body.members.find((row: { key: string }) => row.key === 'service');
    expect(deploy.blockers).toEqual([
      { kind: 'release-read-error', message: 'Cannot read library tags: git ls-remote failed: could not resolve host' },
    ]);
    // A never-read triple is a wait; a pinned receipt is satisfied.
    expect(service.blockers).toEqual([{ kind: 'release-wait', message: 'Waiting for library tag v2.4.0' }]);
  });

  it('names a refused release apart from a wait', async () => {
    const members = [member('service', true, '/repos/service'), member('deploy', false, '/repos/deploy')];
    const routeDeps = deps(members, {
      status: readers({ bookReleases: () => [{ prereq: LIBRARY_26, state: { state: 'refused', reason: 'the tag does not contain the producer merge' } }] }),
    });
    const { body } = await call(routeDeps, 'GET', '/api/issues/SVC-42/members');
    expect(body.blockers).toEqual([{ kind: 'release-refused', message: 'library tag v2.6.0 cannot satisfy this wait: the tag does not contain the producer merge' }]);
  });

  it('refuses a local path outside the registered member roots with 400 before any comparison', async () => {
    const members = [member('service', true, '/repos/service'), member('deploy', false, '/repos/deploy')];
    const status = readers();
    const routeDeps = deps(members, { status });

    for (const repo of ['/etc', '/repos/deploy/sub', '/repos/other', 'repos/deploy']) {
      const refused = await call(routeDeps, 'GET', `/api/issues/SVC-42/members?repo=${encodeURIComponent(repo)}`);
      expect(refused.status).toBe(400);
      expect(String(refused.body.error)).toContain('registered checkout');
    }
    // An ordinary issue has no member roots at all.
    expect((await call(routeDeps, 'GET', '/api/issues/SVC-9/members?repo=%2Frepos%2Fservice')).status).toBe(400);
    expect(status.compare).not.toHaveBeenCalled();

    const one = await call(routeDeps, 'GET', `/api/issues/SVC-42/members?repo=${encodeURIComponent('/repos/deploy/')}`);
    expect(one.status).toBe(200);
    expect(status.compare).toHaveBeenCalledTimes(1);
    expect(status.compare).toHaveBeenCalledWith('/repos/deploy', 'origin/main', 'head-deploy');
    expect(one.body.members.find((row: { key: string }) => row.key === 'deploy').comparison).toBeDefined();
    expect('comparison' in one.body.members.find((row: { key: string }) => row.key === 'service')).toBe(false);
  });

  it('returns PR checks, merge state, landed counts and member blockers', async () => {
    const members = [
      member('service', true, '/repos/service'),
      member('deploy', false, '/repos/deploy'),
      member('docs', false, '/repos/docs', { state: 'preparing' }),
    ];
    const mergeSet = {
      repos: [
        { repoKey: 'service', artifactUrl: 'https://github.com/acme/service/pull/5', repoMerge: 'merged' },
        { repoKey: 'deploy', artifactUrl: 'https://github.com/acme/deploy/pull/9', repoMerge: 'failed' },
      ],
    } as unknown as MergeSet;
    const routeDeps = deps(members, {
      mergeSet: () => mergeSet,
      status: readers({
        memberPrFacts: async () => [
          { key: 'service', pr: pr(5, { merged: true, url: 'https://github.com/acme/service/pull/5' }), repoMerge: 'merged' },
          { key: 'deploy', pr: pr(9, { checks: 'red', url: 'https://github.com/acme/deploy/pull/9' }), repoMerge: 'failed' },
          { key: 'docs', pr: null },
        ],
      }),
    });

    const { body } = await call(routeDeps, 'GET', '/api/issues/SVC-42/members');
    expect(body).toMatchObject({ landedCount: 1, requiredCount: 3, blockers: [] });
    const [service, deploy, docs] = body.members;
    expect(service).toMatchObject({ pr: { url: 'https://github.com/acme/service/pull/5', number: '5', state: 'merged', checks: 'passing' }, merge: 'merged', blockers: [] });
    expect(deploy).toMatchObject({ pr: { number: '9', state: 'open', checks: 'failing' }, merge: 'failed' });
    expect(deploy.blockers.map((b: { kind: string }) => b.kind)).toEqual(['merge-failed', 'pr-checks']);
    expect(docs.pr).toBeNull();
    expect('merge' in docs).toBe(false);
    expect(docs.blockers.map((b: { kind: string }) => b.kind)).toEqual(['member-preparing', 'pr-missing']);
  });

  it('shows the merge-set PR as unknown when the listings do not answer in time', async () => {
    vi.useFakeTimers();
    const members = [member('service', true, '/repos/service'), member('deploy', false, '/repos/deploy')];
    const routeDeps = deps(members, {
      mergeSet: () => ({ repos: [{ repoKey: 'deploy', artifactUrl: 'https://github.com/acme/deploy/pull/9', repoMerge: 'pending' }] }) as unknown as MergeSet,
      status: readers({ memberPrFacts: () => new Promise(() => {}) }),
    });
    const pending = call(routeDeps, 'GET', '/api/issues/SVC-42/members');
    await vi.advanceTimersByTimeAsync(MEMBER_PR_READ_TIMEOUT_MS);
    const { status, body } = await pending;
    expect(status).toBe(200);
    expect(body).toMatchObject({ landedCount: 0, requiredCount: 2 });
    expect(body.members[1]).toMatchObject({ pr: { url: 'https://github.com/acme/deploy/pull/9', state: 'unknown', checks: 'unknown' }, merge: 'pending', blockers: [] });
    expect(body.members[0].pr).toBeNull();
  });

  it('schedules a refresh after a completed attach or remove, never after a dry run or a refusal', async () => {
    const members = [member('service', true, '/repos/service'), member('deploy', false, '/repos/deploy')];
    const refresh = vi.fn();
    const routeDeps = deps(members, { refresh });

    expect((await call(routeDeps, 'POST', '/api/issues/SVC-42/members', { projects: ['deploy'], dryRun: true })).status).toBe(200);
    expect((await call(routeDeps, 'POST', '/api/issues/SVC-42/members', { projects: ['nope'] })).status).toBe(400);
    expect(refresh).not.toHaveBeenCalled();

    expect((await call(routeDeps, 'POST', '/api/issues/SVC-42/members', { projects: ['deploy'] })).status).toBe(200);
    expect(refresh).toHaveBeenCalledWith('SVC-42');
    expect((await call(routeDeps, 'POST', '/api/issues/SVC-42/members', { projects: ['deploy'], intent: 'remove' })).status).toBe(200);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('reads book release waits through the release evidence cache and skips a closed or parked issue', async () => {
    const reads: string[] = [];
    const cache = createReleaseEvidenceCache({
      read: async (prereq) => {
        reads.push(prereq.tag);
        if (prereq.tag === 'v2.5.0') throw new Error('git ls-remote failed: could not resolve host');
        return { state: 'waiting', reason: `${prereq.project} has no tag ${prereq.tag}` };
      },
    });
    const item = (issue: string, releasePrereqs: typeof LIBRARY_24[]) => ({ issue, lane: 'main', order: 1, prereqs: [], releasePrereqs });
    const books: Record<string, OrderBook[]> = {
      '/plan/service': [
        { id: 'b1', status: 'running', items: [item('SVC-42', [LIBRARY_24]), item('SVC-43', [LIBRARY_26])] } as unknown as OrderBook,
        { id: 'b0', status: 'draft', items: [item('SVC-42', [LIBRARY_26])] } as unknown as OrderBook,
      ],
      '/plan/deploy': [{ id: 'b2', status: 'ready', items: [item('SVC-42', [LIBRARY_25, LIBRARY_24])] } as unknown as OrderBook],
    };
    const issueStates = new Map<string, OrderIssueState>([['SVC-42', { issue: 'SVC-42', open: true, parked: false }]]);
    const bookDeps: BookReleaseDeps = {
      // Two projects sharing one plan home read its books once.
      panDirs: () => ['/plan/service', '/plan/deploy', '/plan/service'],
      listBooks: (panDir) => books[panDir] ?? [],
      lookup: (ids) => new Map(ids.flatMap((id) => (issueStates.has(id.toUpperCase()) ? [[id.toUpperCase(), issueStates.get(id.toUpperCase())!] as const] : []))),
      cache,
    };
    const members = [member('service', true, '/repos/service'), member('deploy', false, '/repos/deploy')];
    const routeDeps = deps(members, { status: readers({ bookReleases: (id) => currentBookReleases(id, bookDeps) }) });

    // Never read yet: each triple shows as a wait, and the peek starts the reads.
    expect((await call(routeDeps, 'GET', '/api/issues/SVC-42/members')).body.blockers).toEqual([
      { kind: 'release-wait', message: 'Waiting for library tag v2.4.0' },
      { kind: 'release-wait', message: 'Waiting for library tag v2.5.0' },
    ]);
    await Promise.all([cache.read(LIBRARY_24), cache.read(LIBRARY_25)]);
    expect(reads.sort()).toEqual(['v2.4.0', 'v2.5.0']);

    expect((await call(routeDeps, 'GET', '/api/issues/SVC-42/members')).body.blockers).toEqual([
      { kind: 'release-wait', message: 'Waiting for library tag v2.4.0' },
      { kind: 'release-read-error', message: 'Cannot read library tags: git ls-remote failed: could not resolve host' },
    ]);

    issueStates.set('SVC-42', { issue: 'SVC-42', open: false, parked: false });
    expect(currentBookReleases('SVC-42', bookDeps)).toEqual([]);
    issueStates.set('SVC-42', { issue: 'SVC-42', open: true, parked: true });
    expect(currentBookReleases('SVC-42', bookDeps)).toEqual([]);
  });
});
