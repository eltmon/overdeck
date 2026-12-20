/**
 * Dev-server owner attribution (PAN-6047 WI-2, D-14, PRD §5.1).
 *
 * Decides which conversation or issue a listening process belongs to, in this order:
 *  1. environ `OVERDECK_CONVERSATION` → that conversation, plus its issue;
 *  2. environ `OVERDECK_AGENT_ID` with an agent state → that agent's issue;
 *  3. environ `OVERDECK_ISSUE_ID` → that issue;
 *  4. the same three checks on up to {@link PARENT_WALK_LIMIT} parent processes;
 *  5. cwd inside `<projectRoot>/workspaces/feature-<id>/` → issue `<ID>`;
 *  6. cwd equal to or inside a conversation's cwd (longest match) → that conversation.
 * `docker-proxy`, unreadable processes and anything left unattributed answer `null` and are
 * dropped from the list.
 *
 * Linux reads `/proc/<pid>/environ`, `/proc/<pid>/stat` and `/proc/<pid>/cwd`. macOS can only
 * read the cwd (`lsof -a -p <pid> -d cwd -Fn`); Windows reads nothing, so its rows stay
 * unattributed. Every reader and input is injectable for tests.
 */
import { execFile as execFileCallback } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import { sep } from 'node:path';
import { promisify } from 'node:util';

import type { BrowserTabOwner } from '@overdeck/contracts';

import { getAgentState } from '../../agents/agent-state-read.js';
import { parseProcStat, type ProcStat } from '../../cloister/runaway-process-patrol.js';
import { listConversations } from '../../overdeck/conversations.js';
import { listProjectsAsync } from '../../projects.js';
import { canonicalPathAsync } from '../../projects/path-containment.js';

export const PARENT_WALK_LIMIT = 8;
const DROPPED_PROCESS_NAMES: ReadonlySet<string> = new Set(['docker-proxy']);

/** Processes whose listeners are never dev servers (`docker-proxy` forwards a container's port). */
export function isDroppedProcessName(name: string | null): boolean {
  return name !== null && DROPPED_PROCESS_NAMES.has(name);
}
const LSOF_TIMEOUT_MS = 5_000;
const LSOF_MAX_BUFFER = 1024 * 1024;
const WORKSPACE_FOLDER = /^feature-(.+)$/;

export interface AttributionConversation {
  readonly name: string;
  readonly cwd: string;
  readonly issueId: string | null;
}

/** What attribution matches against, loaded once per scan. */
export interface AttributionInputs {
  /** Canonical project roots. */
  readonly projectRoots: ReadonlyArray<string>;
  readonly conversations: ReadonlyArray<AttributionConversation>;
  /** The issue of an agent with a state file, or null. */
  readonly agentIssue: (agentId: string) => string | null;
}

export interface AttributionDeps {
  readonly platform?: NodeJS.Platform;
  readonly readEnviron?: (pid: number) => Promise<Record<string, string> | null>;
  readonly readStat?: (pid: number) => Promise<ProcStat | null>;
  readonly readCwd?: (pid: number) => Promise<string | null>;
}

export async function loadAttributionInputs(): Promise<AttributionInputs> {
  const projects = await listProjectsAsync();
  const projectRoots = await Promise.all(projects.map(({ config }) => canonicalPathAsync(config.path)));
  const conversations = await Promise.all(
    listConversations().map(async (conversation) => ({
      name: conversation.name,
      cwd: await canonicalPathAsync(conversation.cwd),
      issueId: conversation.issueId,
    })),
  );
  return {
    projectRoots,
    conversations,
    agentIssue: (agentId) => {
      try {
        return getAgentState(agentId)?.issueId ?? null;
      } catch {
        return null;
      }
    },
  };
}

export function parseEnviron(content: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of content.split('\0')) {
    const eq = entry.indexOf('=');
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/** The cwd in `lsof -a -p <pid> -d cwd -Fn` output. */
export function parseLsofCwd(raw: string): string | null {
  for (const line of raw.split('\n')) {
    if (line.startsWith('n') && line.length > 1) return line.slice(1);
  }
  return null;
}

const readLinuxEnviron = async (pid: number): Promise<Record<string, string> | null> => {
  const content = await readFile(`/proc/${pid}/environ`, 'utf-8').catch(() => null);
  return content == null ? null : parseEnviron(content);
};

const readLinuxStat = async (pid: number): Promise<ProcStat | null> => {
  const content = await readFile(`/proc/${pid}/stat`, 'utf-8').catch(() => null);
  return content ? parseProcStat(content) : null;
};

const readDarwinCwd = async (pid: number): Promise<string | null> => {
  try {
    const { stdout } = await promisify(execFileCallback)('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      timeout: LSOF_TIMEOUT_MS,
      maxBuffer: LSOF_MAX_BUFFER,
      encoding: 'utf8',
    });
    return parseLsofCwd(stdout);
  } catch {
    return null;
  }
};

const none = async (): Promise<null> => null;

interface ResolvedDeps {
  readonly readEnviron: (pid: number) => Promise<Record<string, string> | null>;
  readonly readStat: (pid: number) => Promise<ProcStat | null>;
  readonly readCwd: (pid: number) => Promise<string | null>;
}

const resolveDeps = (deps: AttributionDeps): ResolvedDeps => {
  const platform = deps.platform ?? process.platform;
  const linux = platform === 'linux';
  return {
    readEnviron: deps.readEnviron ?? (linux ? readLinuxEnviron : none),
    readStat: deps.readStat ?? (linux ? readLinuxStat : none),
    readCwd:
      deps.readCwd ??
      (linux
        ? (pid) => readlink(`/proc/${pid}/cwd`).catch(() => null)
        : platform === 'darwin'
          ? readDarwinCwd
          : none),
  };
};

const conversationOwners = (
  name: string,
  inputs: AttributionInputs,
): ReadonlyArray<BrowserTabOwner> => {
  const issueId = inputs.conversations.find((conversation) => conversation.name === name)?.issueId;
  return issueId
    ? [{ kind: 'conversation', name }, { kind: 'issue', issueId: issueId.toUpperCase() }]
    : [{ kind: 'conversation', name }];
};

/** Owners named by one process's Overdeck environment, or null. */
const environOwners = (
  env: Record<string, string>,
  inputs: AttributionInputs,
): ReadonlyArray<BrowserTabOwner> | null => {
  const session = env['OVERDECK_CONVERSATION']?.trim();
  // The variable holds the conversation's terminal session: `conv-<name>`, or the whole name of a
  // conversation stored with the prefix (`conv-flywheel`).
  const stripped = session?.startsWith('conv-') ? session.slice('conv-'.length) : session;
  const name = inputs.conversations.some((conversation) => conversation.name === session) ? session : stripped;
  // A name the conversation list does not know (an agent session, an archived one) falls through
  // to the agent and issue variables, and is the owner only when they name nothing.
  if (name && inputs.conversations.some((conversation) => conversation.name === name)) return conversationOwners(name, inputs);
  const agentId = env['OVERDECK_AGENT_ID']?.trim();
  const agentIssue = agentId ? inputs.agentIssue(agentId) : null;
  if (agentIssue) return [{ kind: 'issue', issueId: agentIssue.toUpperCase() }];
  const issueId = env['OVERDECK_ISSUE_ID']?.trim();
  if (issueId) return [{ kind: 'issue', issueId: issueId.toUpperCase() }];
  if (name) return conversationOwners(name, inputs);
  return null;
};

const isInside = (path: string, root: string): boolean => path === root || path.startsWith(`${root}${sep}`);

/** Owners named by a process's cwd, or null. */
export function cwdOwners(cwd: string, inputs: AttributionInputs): ReadonlyArray<BrowserTabOwner> | null {
  for (const root of inputs.projectRoots) {
    const workspaces = `${root}${sep}workspaces${sep}`;
    if (!cwd.startsWith(workspaces)) continue;
    const folder = cwd.slice(workspaces.length).split(sep)[0] ?? '';
    const issueId = WORKSPACE_FOLDER.exec(folder)?.[1];
    if (issueId) return [{ kind: 'issue', issueId: issueId.toUpperCase() }];
  }
  let best: AttributionConversation | null = null;
  for (const conversation of inputs.conversations) {
    if (!isInside(cwd, conversation.cwd)) continue;
    if (best === null || conversation.cwd.length > best.cwd.length) best = conversation;
  }
  return best === null ? null : [{ kind: 'conversation', name: best.name }];
}

/** The owners of the process `pid` that holds a listener, or null to drop the listener. */
export async function attributeProcess(
  pid: number,
  processName: string | null,
  inputs: AttributionInputs,
  deps: AttributionDeps = {},
): Promise<ReadonlyArray<BrowserTabOwner> | null> {
  if (processName !== null && DROPPED_PROCESS_NAMES.has(processName)) return null;
  const resolved = resolveDeps(deps);
  let current = pid;
  for (let depth = 0; depth <= PARENT_WALK_LIMIT; depth += 1) {
    const [env, stat] = await Promise.all([resolved.readEnviron(current), resolved.readStat(current)]);
    if (depth === 0 && stat !== null && DROPPED_PROCESS_NAMES.has(stat.comm)) return null;
    const owners = env === null ? null : environOwners(env, inputs);
    if (owners !== null) return owners;
    if (stat === null || stat.ppid <= 1) break;
    current = stat.ppid;
  }
  const cwd = await resolved.readCwd(pid);
  return cwd === null ? null : cwdOwners(cwd, inputs);
}
