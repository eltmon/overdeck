/**
 * PAN-7259: what a conversation still has open although its last turn ended. A
 * turn also ends when the agent waits for a background command that wakes it
 * later, so an ended turn alone does not mean the conversation is finished.
 *
 * Read in this order; the first answer wins, and a check that fails is an answer:
 *
 * 1. Background work: a Bash command, a Monitor watch or a subagent that the
 *    transcript started and never saw end. A command that has been quiet for a
 *    long time still counts, because nothing says it stopped.
 * 2. A worktree it uses with uncommitted or unpushed work. It uses its own
 *    working directory and every worktree of the project it created, entered or
 *    wrote to, except another unarchived conversation's working directory. An
 *    unpushed commit that a merged pull request holds is not work.
 * 3. An open pull request linked to it.
 * 4. Another issue, named by the branch or folder of a worktree it uses, that
 *    the tracker does not report closed.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline';

import { parseBackgroundTaskNotification } from '../../dashboard/server/services/conversation/background-tasks.js';
import { createTaskNotificationScanner, listSubagentSummaries } from '../../dashboard/server/services/conversation/subagents.js';
import { gitWorktreeList } from '../git/worktree-list.js';
import { listConversationPullRequests } from '../overdeck/conversation-pull-requests.js';
import type { LegacyConversation } from '../overdeck/conversations.js';
import { readIssueFromTracker } from '../overdeck/derived-issue-state.js';
import { gitHubRepoForListing } from '../overdeck/github-listing-repos.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { commitIsMerged } from './close-out-holds.js';
import { atOrInside, ISSUE_WORKSPACE, realOrSelf, uncommittedReason, unpushedReason, worktreeGit } from './handoff-worktree.js';
import { RALLY_ID } from '../issue-id-pattern.js';

export interface ConversationOpenWorkDeps {
  /** `git worktree list --porcelain` of the project, or '' without one. */
  worktreeList?: (issueId: string) => Promise<string>;
  /** Working directories of the other unarchived conversations. */
  otherCwds?: (name: string) => string[];
  git?: (args: string[], cwd: string) => Promise<string>;
  /** Whether the worktree's HEAD reached its target through a merged pull request. */
  headIsMerged?: (path: string) => Promise<boolean>;
  /** Links of the open pull requests of the conversation, as `owner/repo#n`. */
  openPullRequests?: (name: string) => string[];
  /** False only when the tracker says the issue is closed, or no project owns the id. */
  issueMayBeOpen?: (issueId: string) => Promise<boolean>;
  now?: () => number;
}

interface TranscriptWork {
  /** What still runs in the background, by task id. */
  background: Map<string, { what: string; endsAt: number | null }>;
  /** Absolute paths the conversation created, entered or wrote to. */
  paths: Set<string>;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null;
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

const ENTERED = /(?:^|[\s;&|(])(?:cd|git\s+-C)\s+(["']?)((?:~|\/|\$HOME|\$\{HOME\})[^\s"';&|)]*)\1/g;
const WORKTREE_ADDED = /\bworktree\s+add\b([^\n;&|]*)/g;

function commandPaths(command: string, cwd: string): string[] {
  const home = (path: string) => path.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir());
  const entered = [...command.matchAll(ENTERED)].map((match) => resolve(home(match[2]!)));
  // A branch name among the arguments resolves to a path that is no worktree.
  const added = [...command.matchAll(WORKTREE_ADDED)].flatMap((match) => match[1]!.trim().split(/\s+/))
    .map((word) => word.replace(/^["']|["']$/g, ''))
    .filter((word) => word !== '' && !word.startsWith('-') && !/[<>*?]/.test(word))
    .map((word) => resolve(cwd, home(word)));
  return [...entered, ...added];
}

/** One pass over a Claude Code transcript. Records a fork copied from its parent are the parent's work. */
export async function readTranscriptWork(file: string): Promise<TranscriptWork> {
  const work: TranscriptWork = { background: new Map(), paths: new Set() };
  const descriptions = new Map<string, string>();
  // Claude Code often writes the end of a short command before the record of its launch. Ids are never reused.
  const ended = new Set<string>();
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    const note = parseBackgroundTaskNotification(line);
    if (note) {
      if (note.taskId) ended.add(note.taskId);
      continue;
    }
    if (!line.includes('"tool_use"') && !line.includes('"toolUseResult"')) continue;
    let record: unknown;
    try { record = JSON.parse(line); } catch { continue; }
    if (!isObject(record) || 'forkedFrom' in record || !isObject(record['message'])) continue;
    const content = Array.isArray(record['message']['content']) ? record['message']['content'].filter(isObject) : [];

    for (const block of content) {
      if (block['type'] !== 'tool_use' || !isObject(block['input'])) continue;
      const input = block['input'];
      const description = text(input['description']) ?? text(input['command']);
      if (description && text(block['id'])) descriptions.set(String(block['id']), description);
      const written = text(input['file_path']) ?? text(input['notebook_path']);
      if (written && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(String(block['name']))) work.paths.add(resolve(written));
      const command = block['name'] === 'Bash' ? text(input['command']) : null;
      for (const path of command ? commandPaths(command, text(record['cwd']) ?? '/') : []) work.paths.add(path);
      const stopped = ['TaskStop', 'KillShell'].includes(String(block['name'])) ? text(input['task_id']) ?? text(input['shell_id']) : null;
      if (stopped) ended.add(stopped);
    }

    const result = record['toolUseResult'];
    if (!isObject(result)) continue;
    // A Monitor's result carries `taskId` with its time limit; a background command's `backgroundTaskId`.
    const watch = typeof result['timeoutMs'] === 'number' ? text(result['taskId']) : null;
    const id = text(result['backgroundTaskId']) ?? watch;
    if (!id) continue;
    const toolUseId = content.find((block) => block['type'] === 'tool_result')?.['tool_use_id'];
    const at = Date.parse(text(record['timestamp']) ?? '');
    const limited = watch !== null && result['persistent'] !== true && Number.isFinite(at);
    work.background.set(id, {
      what: descriptions.get(String(toolUseId)) ?? id,
      endsAt: limited ? at + (result['timeoutMs'] as number) : null,
    });
  }
  for (const id of ended) work.background.delete(id);
  return work;
}

async function runningSubagent(file: string, now: number): Promise<string | null> {
  const subagents = await listSubagentSummaries(file, new Set(), await createTaskNotificationScanner(file)(), now);
  return subagents.find((agent) => agent.status === 'running')?.agentId ?? null;
}

interface Worktree { path: string; branch: string | null }

/** The linked worktrees of a porcelain list, without the primary checkout (its first entry) and the deleted ones. */
function linkedWorktrees(porcelain: string): Worktree[] {
  return porcelain.split(/\n\s*\n/).slice(1).flatMap((block) => {
    const lines = block.split('\n');
    const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length).trim();
    if (!path || lines.some((line) => /^prunable\b/.test(line))) return [];
    return [{ path, branch: lines.find((line) => line.startsWith('branch '))?.slice('branch refs/heads/'.length).trim() ?? null }];
  });
}

const defaultDeps: Required<ConversationOpenWorkDeps> = {
  worktreeList: async (issueId) => {
    const project = resolveProjectFromIssueSync(issueId);
    return project ? gitWorktreeList(project.projectPath) : '';
  },
  otherCwds: (name) => (getOverdeckDatabase()
    .prepare(`SELECT cwd FROM conversations WHERE archived_at IS NULL AND origin <> 'vault' AND name <> ?`)
    .all(name) as Array<{ cwd: string | null }>).flatMap((row) => (row.cwd ? [row.cwd] : [])),
  git: worktreeGit,
  headIsMerged: async (path) => {
    const slug = await gitHubRepoForListing(path);
    return slug !== null && commitIsMerged(slug, (await worktreeGit(['rev-parse', 'HEAD'], path)).trim());
  },
  openPullRequests: (name) => listConversationPullRequests(name)
    .filter((link) => link.dismissedAt === null && link.snapshot?.state === 'open')
    .map((link) => `${link.repository}#${link.number}`),
  issueMayBeOpen: async (issueId) => resolveProjectFromIssueSync(issueId) !== null
    && (await readIssueFromTracker(issueId))?.open !== false,
  now: Date.now,
};

async function usedWorktrees(conv: LegacyConversation, issueId: string, paths: ReadonlySet<string>, deps: Required<ConversationOpenWorkDeps>): Promise<Worktree[]> {
  const cwd = await realOrSelf(conv.cwd);
  const others = new Set(await Promise.all(deps.otherCwds(conv.name).map(realOrSelf)));
  const linked = linkedWorktrees(await deps.worktreeList(issueId));
  const used = linked.filter(({ path }) => atOrInside(cwd, path)
    || (!others.has(path) && !ISSUE_WORKSPACE.test(path) && [...paths].some((entered) => atOrInside(entered, path))));
  // A working directory in another repository is in no list of this project.
  if (!used.some(({ path }) => atOrInside(cwd, path)) && !linked.some(({ path }) => atOrInside(cwd, path))) used.push({ path: cwd, branch: null });
  return used;
}

async function unsavedWork(path: string, deps: Required<ConversationOpenWorkDeps>): Promise<string | null> {
  if (!await stat(path).then(() => true, () => false)) return null;
  try {
    await deps.git(['rev-parse', '--show-toplevel'], path);
  } catch (error) {
    if (/not a git repository/i.test(String((error as { stderr?: unknown }).stderr ?? error))) return null;
    throw error;
  }
  const uncommitted = await uncommittedReason(path, deps.git);
  if (uncommitted) return uncommitted;
  const unpushed = await unpushedReason(path, deps.git);
  return unpushed && !await deps.headIsMerged(path) ? unpushed : null;
}

/** Why the conversation is not finished although its turn ended, or null. `issueId` is the issue being closed out. */
export async function conversationOpenWork(conv: LegacyConversation, file: string, issueId: string, overrides: ConversationOpenWorkDeps = {}): Promise<string | null> {
  const deps: Required<ConversationOpenWorkDeps> = { ...defaultDeps, ...overrides };
  const now = deps.now();
  const work = await readTranscriptWork(file);
  // A conversation that has ended has no process left that could run anything.
  if (conv.status !== 'ended') {
    const running = [...work.background.values()].find(({ endsAt }) => endsAt === null || endsAt > now);
    if (running) return `a background command is still running: ${running.what.split('\n')[0]!.slice(0, 120)}`;
    const subagent = await runningSubagent(file, now);
    if (subagent) return `its background agent ${subagent} is still running`;
  }

  const worktrees = await usedWorktrees(conv, issueId, work.paths, deps);
  for (const { path } of worktrees) {
    let unsaved: string | null;
    try {
      unsaved = await unsavedWork(path, deps);
    } catch (error) {
      unsaved = `could not be checked: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`;
    }
    if (unsaved) return `unsaved work in ${path}: ${unsaved}`;
  }

  const [pullRequest] = deps.openPullRequests(conv.name);
  if (pullRequest) return `its pull request ${pullRequest} is still open`;

  const named = worktrees.flatMap(({ path, branch }) => `${branch ?? ''} ${basename(path)}`.match(new RegExp(`(?<=(?:feature|strike)[/-])${RALLY_ID}|[a-z]+-\\d+(?![a-z\\d])`, 'gi')) ?? []);
  for (const other of new Set(named.map((id) => id.toUpperCase()))) {
    if (other !== issueId.toUpperCase() && await deps.issueMayBeOpen(other)) return `it works on ${other}, which is not closed`;
  }
  return null;
}
