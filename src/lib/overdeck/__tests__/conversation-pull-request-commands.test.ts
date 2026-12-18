import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// PAN-3822: explicit link/unlink commands shared by the dashboard routes and
// `pan conv link-pr` / `unlink-pr` / `prs`. Real temp overdeck.db; the git
// origin read is injected.

const TEST_HOME = join(tmpdir(), `pr-link-cmd-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;
process.env.HOME = TEST_HOME;

const REPO_PATH = join(TEST_HOME, 'projects', 'overdeck');
const OTHER_CWD = join(TEST_HOME, 'scratch');
const NO_REPO_PATH = join(TEST_HOME, 'projects', 'norepo');

const emitOnlyMock = vi.fn();
vi.mock('../../../dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: emitOnlyMock })),
}));

const { archiveConversation, createConversation } = await import('../conversations.js');
const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../infra.js');
const {
  linkCreatedPullRequestToIssueConversations,
  listConversationPullRequests,
  unlinkConversationPullRequest,
  upsertBranchPullRequestLink,
} = await import('../conversation-pull-requests.js');
const {
  getConversationPullRequests,
  getPullRequestConversations,
  linkPullRequestToConversation,
  listPullRequestLinks,
  resolveConversationPullRequestRepos,
  syncConversationPullRequests,
  unlinkPullRequestFromConversation,
} = await import('../conversation-pull-request-commands.js');

const deps = { readOriginRemote: async (dir: string) => (dir === REPO_PATH ? 'git@github.com:eltmon/overdeck.git' : null) };
const PR_URL = 'https://github.com/eltmon/overdeck/pull/42';

function conversation(name: string, cwd: string = join(REPO_PATH, 'workspaces', name), issueId?: string): string {
  createConversation({ name, tmuxSession: `conv-${name}`, cwd, title: name, issueId });
  return name;
}

function conversationId(name: string): string {
  return getOverdeckDatabase().prepare('SELECT id FROM conversations WHERE name = ?').get<{ id: string }>(name)!.id;
}

function emittedEffectiveNumbers(): Array<number | null> {
  return emitOnlyMock.mock.calls.map(([event]) => (event as { payload: { effective: { number: number } | null } }).payload.effective?.number ?? null);
}

beforeAll(() => {
  mkdirSync(REPO_PATH, { recursive: true });
  mkdirSync(OTHER_CWD, { recursive: true });
  mkdirSync(NO_REPO_PATH, { recursive: true });
  writeFileSync(
    join(TEST_HOME, 'projects.yaml'),
    [
      'projects:',
      '  overdeck:',
      '    name: Overdeck',
      `    path: ${REPO_PATH}`,
      '    github_repo: Eltmon/Overdeck',
      '  norepo:',
      '    name: No Repo',
      `    path: ${NO_REPO_PATH}`,
      '',
    ].join('\n'),
    'utf-8',
  );
});

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

beforeEach(() => {
  closeOverdeckDatabase();
  getOverdeckDatabase().exec('DELETE FROM conversation_pull_requests; DELETE FROM conversations;');
  emitOnlyMock.mockClear();
});

describe('resolveConversationPullRequestRepos', () => {
  it('lists the project repo first and dedupes the matching origin remote', async () => {
    const { repos, projectKey } = await resolveConversationPullRequestRepos({ cwd: join(REPO_PATH, 'x'), projectKey: null }, deps);
    expect(repos).toEqual([{ host: 'github.com', repository: 'eltmon/overdeck', forge: 'github' }]);
    expect(projectKey).toBe('overdeck');
  });

  it('falls back to the cwd origin for a conversation outside every project', async () => {
    const { repos, projectKey } = await resolveConversationPullRequestRepos(
      { cwd: OTHER_CWD, projectKey: null },
      { readOriginRemote: async () => 'https://github.com/someone/scratch.git' },
    );
    expect(repos).toEqual([{ host: 'github.com', repository: 'someone/scratch', forge: 'github' }]);
    expect(projectKey).toBeNull();
  });
});

describe('linkPullRequestToConversation', () => {
  it('links a PR URL as manual, returns 201, and emits the effective link', async () => {
    const name = conversation('link-url');
    const result = await linkPullRequestToConversation(name, `${PR_URL}/files`, 'manual', deps);
    expect(result).toMatchObject({ ok: true, status: 201, body: { number: 42, source: 'manual', url: PR_URL } });
    expect(listConversationPullRequests(name)).toHaveLength(1);
    expect(emittedEffectiveNumbers()).toEqual([42]);
  });

  it('resolves #42 and owner/repo#42 against the project repository', async () => {
    const name = conversation('link-short');
    expect(await linkPullRequestToConversation(name, '#42', 'agent', deps)).toMatchObject({ ok: true, body: { url: PR_URL, source: 'agent' } });
    expect(await linkPullRequestToConversation(name, 'eltmon/overdeck#43', 'agent', deps)).toMatchObject({ ok: true, body: { number: 43 } });
  });

  it('refuses a foreign repository and never stores it', async () => {
    const name = conversation('link-foreign');
    const result = await linkPullRequestToConversation(name, 'https://github.com/someone/else/pull/1', 'manual', deps);
    expect(result).toMatchObject({ ok: false, status: 400, body: { code: 'foreign_repository' } });
    expect(listConversationPullRequests(name)).toEqual([]);
    expect(emitOnlyMock).not.toHaveBeenCalled();
  });

  it('links a full PR URL on a conversation whose project has no repository (PAN-6721)', async () => {
    const name = conversation('link-norepo', join(NO_REPO_PATH, 'x'));
    const result = await linkPullRequestToConversation(name, 'https://github.com/someone/else/pull/7', 'manual', deps);
    expect(result).toMatchObject({ ok: true, status: 201, body: { number: 7, repository: 'someone/else', source: 'manual' } });
    expect(listConversationPullRequests(name)).toHaveLength(1);
    expect(emitOnlyMock).toHaveBeenCalledTimes(1);
  });

  it('links a full GitLab MR URL on a conversation outside every project with no origin (PAN-6721)', async () => {
    const name = conversation('link-no-origin', OTHER_CWD);
    const mrUrl = 'https://gitlab.example.com/group/app/-/merge_requests/3';
    const result = await linkPullRequestToConversation(name, mrUrl, 'manual', deps);
    expect(result).toMatchObject({ ok: true, status: 201, body: { url: mrUrl } });
  });

  it('refuses #42 on a project with no repository and names the github_repo setting (PAN-6721)', async () => {
    const name = conversation('link-norepo-short', join(NO_REPO_PATH, 'x'));
    const result = await linkPullRequestToConversation(name, '#42', 'manual', deps);
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      body: {
        code: 'invalid_ref',
        error: 'Cannot resolve "#42": project "norepo" has no repository configured. Set github_repo or gitlab_repo for it in projects.yaml, or paste the full pull request URL.',
      },
    });
    expect(listConversationPullRequests(name)).toEqual([]);
  });

  it('refuses #42 outside every project with the no-project message (PAN-6721)', async () => {
    const name = conversation('link-no-project-short', OTHER_CWD);
    const result = await linkPullRequestToConversation(name, '#42', 'manual', deps);
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      body: {
        code: 'invalid_ref',
        error: 'Cannot resolve "#42": this conversation has no project and its working directory has no GitHub or GitLab origin remote. Paste the full pull request URL.',
      },
    });
    expect(listConversationPullRequests(name)).toEqual([]);
  });

  it('refuses garbage and an issue URL as invalid_ref', async () => {
    const name = conversation('link-garbage');
    expect(await linkPullRequestToConversation(name, 'hello', 'manual', deps)).toMatchObject({ status: 400, body: { code: 'invalid_ref' } });
    expect(await linkPullRequestToConversation(name, 'https://github.com/eltmon/overdeck/issues/42', 'manual', deps))
      .toMatchObject({ status: 400, body: { code: 'invalid_ref' } });
  });

  it('returns 404 for an unknown conversation', async () => {
    expect(await linkPullRequestToConversation('nope', PR_URL, 'manual', deps)).toMatchObject({ status: 404, body: { code: 'not_found' } });
  });

  it('upgrades a branch link in place, keeping its snapshot, and relinking keeps one row', async () => {
    const name = conversation('link-upgrade');
    upsertBranchPullRequestLink(conversationId(name), { host: 'github.com', repository: 'eltmon/overdeck', number: 42, url: PR_URL }, {
      state: 'open', isDraft: false, title: 'Branch PR', headBranch: 'feature/x', baseBranch: 'main',
      reviewState: 'none', checks: 'passing', mergeable: true, additions: null, deletions: null, changedFiles: null,
      author: null, updatedAt: null, mergedAt: null, closedAt: null, syncedAt: '2026-09-24T00:00:00Z',
    } as never);
    await linkPullRequestToConversation(name, PR_URL, 'manual', deps);
    await linkPullRequestToConversation(name, '#42', 'agent', deps);
    const links = listConversationPullRequests(name);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ source: 'agent', snapshot: { title: 'Branch PR' } });
  });

  it('starts the snapshot refresh and emits again when it lands', async () => {
    const name = conversation('link-refresh');
    let release: () => void = () => {};
    const refreshLink = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    await linkPullRequestToConversation(name, PR_URL, 'manual', { ...deps, refreshLink });
    expect(refreshLink).toHaveBeenCalledWith(expect.objectContaining({ number: 42 }));
    expect(emitOnlyMock).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(() => expect(emitOnlyMock).toHaveBeenCalledTimes(2));
  });
});

describe('unlinkPullRequestFromConversation', () => {
  it('dismisses the link, so the sweep cannot re-add it, and an explicit relink clears the dismissal', async () => {
    const name = conversation('unlink');
    await linkPullRequestToConversation(name, PR_URL, 'manual', deps);
    emitOnlyMock.mockClear();

    const result = await unlinkPullRequestFromConversation(name, '#42', deps);
    expect(result).toMatchObject({ ok: true, status: 200, body: { unlinked: true, link: { number: 42 } } });
    expect(emittedEffectiveNumbers()).toEqual([null]);
    const view = getConversationPullRequests(name);
    expect(view).toMatchObject({ ok: true, body: { effective: null } });
    expect(listConversationPullRequests(name)[0]?.dismissedAt).not.toBeNull();
    expect(upsertBranchPullRequestLink(conversationId(name), { host: 'github.com', repository: 'eltmon/overdeck', number: 42, url: PR_URL }, {} as never)).toBe(false);

    await linkPullRequestToConversation(name, PR_URL, 'created', deps);
    expect(listConversationPullRequests(name)[0]?.dismissedAt).not.toBeNull();

    await linkPullRequestToConversation(name, PR_URL, 'manual', deps);
    expect(listConversationPullRequests(name)[0]).toMatchObject({ dismissedAt: null, source: 'manual' });
  });

  it('returns not_linked for a PR that is not linked (or already unlinked)', async () => {
    const name = conversation('unlink-missing');
    expect(await unlinkPullRequestFromConversation(name, PR_URL, deps)).toMatchObject({ status: 404, body: { code: 'not_linked' } });
    await linkPullRequestToConversation(name, PR_URL, 'manual', deps);
    await unlinkPullRequestFromConversation(name, PR_URL, deps);
    expect(await unlinkPullRequestFromConversation(name, PR_URL, deps)).toMatchObject({ status: 404, body: { code: 'not_linked' } });
  });

  it('returns 404 for an unknown conversation', async () => {
    expect(await unlinkPullRequestFromConversation('nope', PR_URL, deps)).toMatchObject({ status: 404, body: { code: 'not_found' } });
  });
});

describe('linkCreatedPullRequestToIssueConversations (pipeline-opened PRs)', () => {
  it('links the PR as created to every agent conversation for the issue, never an operator one', () => {
    const work = conversation('agent-pan-3822', join(REPO_PATH, 'workspaces', 'feature-pan-3822'), 'PAN-3822');
    const review = conversation('specialist-review-pan-3822', REPO_PATH, 'pan-3822');
    const operator = conversation('operator-chat', REPO_PATH, 'PAN-3822');
    conversation('agent-pan-9999', REPO_PATH, 'PAN-9999');

    expect(linkCreatedPullRequestToIssueConversations('PAN-3822', PR_URL).sort()).toEqual([review, work].sort());
    expect(listConversationPullRequests(work)).toEqual([expect.objectContaining({ number: 42, source: 'created', url: PR_URL })]);
    expect(listConversationPullRequests(review)).toHaveLength(1);
    expect(listConversationPullRequests(operator)).toEqual([]);
    expect(listConversationPullRequests('agent-pan-9999')).toEqual([]);
    expect(emitOnlyMock).toHaveBeenCalledTimes(2);
  });

  it('is idempotent and leaves an operator dismissal alone', () => {
    const work = conversation('agent-pan-1', REPO_PATH, 'PAN-1');
    linkCreatedPullRequestToIssueConversations('PAN-1', PR_URL);
    emitOnlyMock.mockClear();
    expect(linkCreatedPullRequestToIssueConversations('PAN-1', PR_URL)).toEqual([]);
    expect(emitOnlyMock).not.toHaveBeenCalled();

    unlinkConversationPullRequest(work, { host: 'github.com', repository: 'eltmon/overdeck', number: 42 });
    expect(linkCreatedPullRequestToIssueConversations('PAN-1', PR_URL)).toEqual([]);
    expect(listConversationPullRequests(work)[0]?.dismissedAt).not.toBeNull();
  });

  it('upgrades an existing branch link to created', () => {
    const work = conversation('agent-pan-2', REPO_PATH, 'PAN-2');
    upsertBranchPullRequestLink(conversationId(work), { host: 'github.com', repository: 'eltmon/overdeck', number: 42, url: PR_URL }, {} as never);
    expect(linkCreatedPullRequestToIssueConversations('PAN-2', PR_URL)).toEqual([work]);
    expect(listConversationPullRequests(work)[0]?.source).toBe('created');
  });

  it('ignores a missing or unparseable URL', () => {
    conversation('agent-pan-3', REPO_PATH, 'PAN-3');
    expect(linkCreatedPullRequestToIssueConversations('PAN-3', undefined)).toEqual([]);
    expect(linkCreatedPullRequestToIssueConversations('PAN-3', 'not a url')).toEqual([]);
  });

  // PAN-4457: operator conversations working inside the issue's workspace get
  // a created link too, without waiting for the sweep.
  describe('workspace-prefix operator conversations (PAN-4457)', () => {
    it('links an operator conversation at the workspace root and one nested under it', () => {
      const ws = join(REPO_PATH, 'workspaces', 'feature-pan-4000');
      const atRoot = conversation('op-at-root', ws, 'PAN-4000');
      const nested = conversation('op-nested', join(ws, 'packages', 'x'), 'PAN-4000');

      const linked = linkCreatedPullRequestToIssueConversations('PAN-4000', PR_URL, ws);

      expect(linked.sort()).toEqual([atRoot, nested].sort());
      expect(listConversationPullRequests(atRoot)).toHaveLength(1);
      expect(listConversationPullRequests(nested)).toHaveLength(1);
    });

    it('never links an operator conversation whose cwd merely shares the workspace path as a prefix', () => {
      const ws = join(REPO_PATH, 'workspaces', 'feature-pan-4001');
      const sibling = conversation('op-sibling', `${ws}-other`, 'PAN-4001');

      const linked = linkCreatedPullRequestToIssueConversations('PAN-4001', PR_URL, ws);

      expect(linked).toEqual([]);
      expect(listConversationPullRequests(sibling)).toEqual([]);
    });

    it('never links an archived operator conversation inside the workspace', () => {
      const ws = join(REPO_PATH, 'workspaces', 'feature-pan-4002');
      const archived = conversation('op-archived', ws, 'PAN-4002');
      archiveConversation(archived);

      const linked = linkCreatedPullRequestToIssueConversations('PAN-4002', PR_URL, ws);

      expect(linked).toEqual([]);
      expect(listConversationPullRequests(archived)).toEqual([]);
    });

    it('treats the workspace path as a literal, never a LIKE wildcard', () => {
      const ws = join(REPO_PATH, 'workspaces', 'feature_x');
      const lookalike = conversation('op-lookalike', join(REPO_PATH, 'workspaces', 'featureAx'), 'PAN-4003');

      const linked = linkCreatedPullRequestToIssueConversations('PAN-4003', PR_URL, ws);

      expect(linked).toEqual([]);
      expect(listConversationPullRequests(lookalike)).toEqual([]);
    });

    it('matches today\'s agent-only behavior when no workspacePath is given', () => {
      const ws = join(REPO_PATH, 'workspaces', 'feature-pan-4004');
      const work = conversation('agent-pan-4004', ws, 'PAN-4004');
      const operator = conversation('op-no-workspace-path', ws, 'PAN-4004');

      const linked = linkCreatedPullRequestToIssueConversations('PAN-4004', PR_URL);

      expect(linked).toEqual([work]);
      expect(listConversationPullRequests(operator)).toEqual([]);
    });
  });
});

const SNAPSHOT_BASE = {
  isDraft: false, title: 'A PR', headBranch: 'feature/x', baseBranch: 'main', reviewState: 'none', checks: 'none',
  mergeable: null, additions: null, deletions: null, changedFiles: null, author: null, updatedAt: null,
  mergedAt: null, closedAt: null, syncedAt: '2026-09-24T00:00:00Z',
};

describe('syncConversationPullRequests (forced refresh)', () => {
  it('refreshes every live, unmerged link, emits for changed conversations, and returns the view', async () => {
    const name = conversation('sync-conv');
    await linkPullRequestToConversation(name, PR_URL, 'manual', deps);
    await linkPullRequestToConversation(name, '#43', 'manual', deps);
    await linkPullRequestToConversation(name, '#44', 'manual', deps);
    await unlinkPullRequestFromConversation(name, '#44', deps);
    const { setPullRequestLinkSnapshot } = await import('../conversation-pull-requests.js');
    setPullRequestLinkSnapshot({ host: 'github.com', repository: 'eltmon/overdeck', number: 43 }, { ...SNAPSHOT_BASE, state: 'merged' } as never);
    emitOnlyMock.mockClear();

    const refresh = vi.fn(async (link: { number: number }) => (link.number === 42 ? [name] : []));
    const result = await syncConversationPullRequests(name, refresh as never);

    expect(refresh.mock.calls.map(([link]) => link.number)).toEqual([42]);
    expect(emitOnlyMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: true, status: 200, body: { links: expect.any(Array) } });
  });

  it('keeps going when one refresh throws, and 404s an unknown conversation', async () => {
    const name = conversation('sync-throws');
    await linkPullRequestToConversation(name, PR_URL, 'manual', deps);
    await linkPullRequestToConversation(name, '#43', 'manual', deps);
    const refresh = vi.fn(async (link: { number: number }) => {
      if (link.number === 42) throw new Error('gh down');
      return [];
    });
    expect(await syncConversationPullRequests(name, refresh as never)).toMatchObject({ ok: true });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(await syncConversationPullRequests('nope', refresh as never)).toMatchObject({ status: 404 });
  });
});

describe('getPullRequestConversations (reverse index)', () => {
  it('lists the conversations with a live link to the PR, never dismissed ones', async () => {
    const a = conversation('rev-a');
    const b = conversation('rev-b');
    const c = conversation('rev-c');
    await linkPullRequestToConversation(a, PR_URL, 'manual', deps);
    await linkPullRequestToConversation(b, PR_URL, 'agent', deps);
    await linkPullRequestToConversation(c, PR_URL, 'manual', deps);
    await unlinkPullRequestFromConversation(c, PR_URL, deps);

    const result = getPullRequestConversations(`${PR_URL}/files`);
    expect(result).toMatchObject({ ok: true, body: { pullRequest: { number: 42 } } });
    const body = (result as { body: { conversations: Array<{ name: string; source: string; id: number }> } }).body;
    expect(body.conversations.map(({ name, source }) => ({ name, source }))).toEqual([
      { name: a, source: 'manual' },
      { name: b, source: 'agent' },
    ]);
    expect(body.conversations[0]?.id).toEqual(expect.any(Number));
  });

  it('refuses a non-PR URL', () => {
    expect(getPullRequestConversations('#42')).toMatchObject({ status: 400, body: { code: 'invalid_ref' } });
  });
});

describe('listPullRequestLinks (all links)', () => {
  it('lists live links with their conversation and effective project, filtered by state and project', async () => {
    const inProject = conversation('all-in');
    const outside = conversation('all-out', OTHER_CWD);
    await linkPullRequestToConversation(inProject, PR_URL, 'manual', deps);
    await linkPullRequestToConversation(inProject, '#43', 'manual', deps);
    await linkPullRequestToConversation(outside, 'https://github.com/someone/scratch/pull/5', 'manual', {
      readOriginRemote: async () => 'https://github.com/someone/scratch.git',
    });
    const { setPullRequestLinkSnapshot } = await import('../conversation-pull-requests.js');
    setPullRequestLinkSnapshot({ host: 'github.com', repository: 'eltmon/overdeck', number: 43 }, { ...SNAPSHOT_BASE, state: 'merged' } as never);

    const all = listPullRequestLinks();
    const links = (all as { body: { links: Array<{ number: number; projectKey: string | null; conversationName: string }> } }).body.links;
    expect(links.map((link) => [link.conversationName, link.number, link.projectKey]).sort()).toEqual([
      ['all-in', 42, 'overdeck'],
      ['all-in', 43, 'overdeck'],
      ['all-out', 5, null],
    ]);
    const open = (listPullRequestLinks({ state: 'open', project: 'overdeck' }) as typeof all & { body: { links: Array<{ number: number }> } }).body.links;
    expect(open.map((link) => link.number)).toEqual([42]);
    expect(listPullRequestLinks({ state: 'bogus' })).toMatchObject({ status: 400, body: { code: 'invalid_filter' } });
  });
});

describe('getConversationRead (GET /api/conversations/:id)', () => {
  it('carries the effective pullRequest and every pullRequests link', async () => {
    const name = conversation('read-conv');
    await linkPullRequestToConversation(name, PR_URL, 'manual', deps);
    await linkPullRequestToConversation(name, '#43', 'manual', deps);
    await unlinkPullRequestFromConversation(name, '#43', deps);
    const { getConversationRead } = await import('../conversation-reads.js');

    const response = await getConversationRead(name, { resolveSessionFile: async () => null, tmuxSessionExists: async () => false });
    const body = response.body as { pullRequest: { number: number } | null; pullRequests: Array<{ number: number }> };
    expect(body.pullRequest?.number).toBe(42);
    expect(body.pullRequests.map((link) => link.number)).toEqual([42, 43]);
  });
});
