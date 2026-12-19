/**
 * Pull-request link tool (PAN-4943 W-PR1 WI-7, FR-2 tool half): link a GitHub
 * or GitLab pull/merge request to a conversation, or, for an Overdeck agent
 * with no `conversation` argument, to its own conversation through
 * `POST /api/self/pull-requests` (C-3). The three watch tools (WI-8) join
 * `PR_LINK_TOOLS` in this module. PAN-6698 adds the two wait tools, which
 * block on the dashboard's PR and CI state one chunk at a time.
 */
import { errorResult, optionalString, requiredString, routeResult, type OverdeckTool, WAIT_CHUNK_MS } from './tool.js';

function conversationPullRequestsPath(name: string): string {
  return `/api/conversations/${encodeURIComponent(name)}/pull-requests`;
}

const linkPullRequest: OverdeckTool = {
  name: 'link_pull_request',
  title: 'Link pull request',
  description:
    'Link a pull or merge request to a conversation. Pass conversation for any conversation (@<machine>/<name> for one on a linked machine); an Overdeck agent may omit it to link to its own conversation.',
  scope: 'tell',
  audience: 'any',
  inputSchema: {
    type: 'object',
    properties: {
      ref: { type: 'string', description: 'A PR/MR URL, #42, or owner/repo#42.' },
      conversation: { type: 'string', description: 'The conversation name; @<machine>/<name> for one on a linked machine. Omit when an Overdeck agent links to its own conversation.' },
    },
    required: ['ref'],
  },
  async run(args, ctx) {
    const ref = requiredString(args, 'ref');
    if (!ref.ok) return ref.error;
    const conversation = args['conversation'];
    if (conversation !== undefined) {
      if (typeof conversation !== 'string' || !conversation.trim()) return errorResult('conversation must be a non-empty string');
      const body: Record<string, unknown> = { ref: ref.value, ...(ctx.isAgent ? { source: 'agent' } : {}) };
      return routeResult(await ctx.api.request('POST', conversationPullRequestsPath(conversation), body));
    }
    if (!ctx.isAgent) return errorResult('conversation is required unless an Overdeck agent calls this tool');
    return routeResult(await ctx.api.request('POST', '/api/self/pull-requests', { ref: ref.value }));
  },
};

export const PR_LINK_TOOLS: readonly OverdeckTool[] = [linkPullRequest];

const watchPullRequest: OverdeckTool = {
  name: 'watch_pull_request',
  title: 'Watch pull request',
  description:
    "Get a message in this conversation when a GitHub pull request's checks fail or pass, its review changes, it gets merge conflicts, or it is merged or closed. Overdeck messages you when it changes; merged or closed ends the watch. Do not poll the PR yourself.",
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: { url: { type: 'string', description: 'A GitHub pull request URL.' } },
    required: ['url'],
  },
  async run(args, ctx) {
    const url = requiredString(args, 'url');
    if (!url.ok) return url.error;
    return routeResult(await ctx.api.request('POST', '/api/self/pull-request-watches', { url: url.value }));
  },
};

const listPullRequestWatches: OverdeckTool = {
  name: 'list_pull_request_watches',
  title: 'List pull request watches',
  description: 'List your own pull request watches.',
  scope: 'read:state',
  audience: 'agent',
  inputSchema: { type: 'object', properties: {} },
  async run(_args, ctx) {
    return routeResult(await ctx.api.request('GET', '/api/self/pull-request-watches'));
  },
};

const unwatchPullRequest: OverdeckTool = {
  name: 'unwatch_pull_request',
  title: 'Stop watching pull request',
  description: 'Stop watching a pull request you are watching, by its watch id (from watch_pull_request or list_pull_request_watches).',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: 'The watch id.' } },
    required: ['id'],
  },
  async run(args, ctx) {
    const id = requiredString(args, 'id');
    if (!id.ok) return id.error;
    return routeResult(await ctx.api.request('DELETE', `/api/self/pull-request-watches/${encodeURIComponent(id.value)}`));
  },
};

export const PR_WATCH_TOOLS: readonly OverdeckTool[] = [watchPullRequest, listPullRequestWatches, unwatchPullRequest];

const PR_WAIT_UNTIL = ['checks', 'review', 'merged', 'mergeable'];
const GITHUB_PR_URL = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/i;

/** A `pending` answer plus the call to make again; anything else passes through. */
function withNext(next: (answer: Record<string, unknown>) => { tool: string; arguments: Record<string, unknown> }) {
  return (json: unknown): unknown => {
    const answer = json as Record<string, unknown> | null;
    return answer?.['status'] === 'pending' ? { ...answer, next: next(answer) } : json;
  };
}

const waitPullRequest: OverdeckTool = {
  name: 'wait_pull_request',
  title: 'Wait for pull request',
  description:
    'Wait until a pull request\'s checks finish, its review decides, it becomes mergeable, or it merges. Returns within 50 s; on status "pending" call next again. On "done", outcome is "success" or "failure" and reason says why. Never poll GitHub yourself.',
  scope: 'read:state',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'A GitHub pull request URL.' },
      until: { type: 'string', enum: PR_WAIT_UNTIL, description: 'What to wait for.' },
    },
    required: ['url', 'until'],
  },
  async run(args, ctx) {
    const url = requiredString(args, 'url');
    if (!url.ok) return url.error;
    const until = requiredString(args, 'until');
    if (!until.ok) return until.error;
    if (!PR_WAIT_UNTIL.includes(until.value)) return errorResult(`until must be one of ${PR_WAIT_UNTIL.join(', ')}`);
    const match = GITHUB_PR_URL.exec(url.value.trim());
    if (!match) return errorResult('url must be a GitHub pull request URL');
    const [, host = '', owner = '', repo = '', number = ''] = match;
    const query = new URLSearchParams({ until: until.value, timeoutMs: String(WAIT_CHUNK_MS), ...(host.toLowerCase() === 'github.com' ? {} : { host }) });
    const path = `/api/github/pull-requests/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}/wait?${query.toString()}`;
    return routeResult(await ctx.api.request('GET', path), withNext(() => ({ tool: 'wait_pull_request', arguments: { url: url.value, until: until.value } })));
  },
};

const waitCi: OverdeckTool = {
  name: 'wait_ci',
  title: 'Wait for CI',
  description:
    'Wait until CI finishes on a commit of a branch (default: the default branch\'s newest CI commit). Returns within 50 s; on status "pending" call next again. On "done", outcome is "success", "failure", or "superseded": a newer commit replaced this one, so wait on supersededBy instead. Never poll GitHub yourself.',
  scope: 'read:state',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      repository: { type: 'string', description: 'owner/repo.' },
      branch: { type: 'string', description: 'The branch; omit for the default branch.' },
      commit: { type: 'string', description: 'The full commit SHA; omit for the branch\'s newest CI commit.' },
    },
    required: ['repository'],
  },
  async run(args, ctx) {
    const repository = requiredString(args, 'repository');
    if (!repository.ok) return repository.error;
    const branch = optionalString(args, 'branch');
    if (!branch.ok) return branch.error;
    const commit = optionalString(args, 'commit');
    if (!commit.ok) return commit.error;
    const [owner, repo, ...rest] = repository.value.trim().split('/');
    if (!owner || !repo || rest.length > 0) return errorResult('repository must be owner/repo');
    const query = new URLSearchParams({ timeoutMs: String(WAIT_CHUNK_MS), ...(branch.value ? { branch: branch.value } : {}), ...(commit.value ? { sha: commit.value } : {}) });
    const path = `/api/github/ci/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/wait?${query.toString()}`;
    return routeResult(await ctx.api.request('GET', path), withNext((answer) => {
      // Name the commit in the next call, so a newer push does not move the wait.
      const sha = commit.value ?? (answer['ci'] as { sha?: unknown } | null)?.sha;
      return { tool: 'wait_ci', arguments: { repository: repository.value, ...(branch.value ? { branch: branch.value } : {}), ...(typeof sha === 'string' ? { commit: sha } : {}) } };
    }));
  },
};

export const PR_WAIT_TOOLS: readonly OverdeckTool[] = [waitPullRequest, waitCi];
