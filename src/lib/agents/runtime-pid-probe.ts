/**
 * Process-subtree probes for harness identity (PAN-3849).
 *
 * Identity is established by walking the pane's REAL process tree (actual
 * pids rooted at `#{pane_pid}`, read from one `ps -eo` snapshot since
 * PAN-6441), never by substring matching on `pgrep -f` — a substring pattern
 * self-matches the probing process and reports a dead agent alive. Kept in its
 * own small module so the liveness oracle (agents/liveness.ts) and its tests
 * can mock this exact boundary.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { getHarnessBehavior } from '../runtimes/behavior.js';
import type { RuntimeName } from '../runtimes/types.js';

const execFileAsync = promisify(execFile);

function matchesHarnessProcess(name: string, expectedProcessNames: ReadonlySet<string>, harness: RuntimeName): boolean {
  return expectedProcessNames.has(name) || (harness === 'muse' && name.startsWith('muse-bin-'));
}

/**
 * PAN-3879: a codex app-server session execs `node dist/codex-app-server-host.js`,
 * so its pane process comm is `node`, not `codex`, and the name-only match above
 * misses it. Confirm via the full command line — matching a bare `node` comm would
 * false-positive on any node child in the subtree. Ported here when PAN-3849 moved
 * the subtree walk out of runtime-command.ts; the check must survive that move or
 * codex conversations read as dead.
 */
function isCodexAppServerHost(harness: RuntimeName, name: string | null, args: string | null): boolean {
  return harness === 'codex' && name === 'node' && args !== null && args.includes('codex-app-server-host');
}

/**
 * One subtree walk ends in three states: the runtime pid, null when the
 * tree was cleanly observed to hold no harness process, or 'indeterminate'
 * when the probe itself failed. An unavailable probe is not evidence of
 * a dead process — callers must treat it as "not dead".
 */
export type RuntimePidProbeResult = number | null | 'indeterminate';

/**
 * Every process on the host at one instant (PAN-6441 FR-1): one `ps` answers
 * the subtree walk for every pane, where the walk used to spawn `ps` and
 * `pgrep` per pid per pane.
 */
export interface ProcessTreeSnapshot {
  readonly commByPid: ReadonlyMap<number, string>;
  readonly argsByPid: ReadonlyMap<number, string>;
  readonly childrenByPpid: ReadonlyMap<number, readonly number[]>;
}

/** procps pads `comm` to the kernel's 15-character TASK_COMM_LEN field. */
const PS_COMM_WIDTH = 15;
const PS_LINE = /^\s*(\d+)\s+(\d+) (.*)$/;

/**
 * Split the text after `pid ppid ` into comm and args. A kernel comm may hold
 * spaces (`tmux: server`), so the padded fixed-width column is read first;
 * when the line does not have that shape (another `ps`), the first word is
 * the comm. Harness names never hold spaces, so either reading matches them.
 */
function splitCommAndArgs(rest: string): { comm: string; args: string } {
  if (rest.length > PS_COMM_WIDTH && rest[PS_COMM_WIDTH] === ' ') {
    const comm = rest.slice(0, PS_COMM_WIDTH).trimEnd();
    if (comm.length > 0 && comm === comm.trimStart()) {
      return { comm, args: rest.slice(PS_COMM_WIDTH + 1).trimStart() };
    }
  }
  const trimmed = rest.trimStart();
  const space = trimmed.search(/\s/);
  if (space === -1) return { comm: trimmed, args: '' };
  return { comm: trimmed.slice(0, space), args: trimmed.slice(space).trimStart() };
}

/** Parse `ps -eo pid=,ppid=,comm=,args=` output. Unparseable lines are skipped. */
export function parseProcessTreeSnapshot(psOutput: string): ProcessTreeSnapshot {
  const commByPid = new Map<number, string>();
  const argsByPid = new Map<number, string>();
  const childrenByPpid = new Map<number, number[]>();
  for (const line of psOutput.split('\n')) {
    const match = PS_LINE.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    const ppid = Number.parseInt(match[2]!, 10);
    const { comm, args } = splitCommAndArgs(match[3]!);
    if (comm.length === 0) continue;
    commByPid.set(pid, comm);
    argsByPid.set(pid, args);
    const siblings = childrenByPpid.get(ppid);
    if (siblings) siblings.push(pid);
    else childrenByPpid.set(ppid, [pid]);
  }
  return { commByPid, argsByPid, childrenByPpid };
}

/** PAN-6476: the longest the process-table read may run. */
const PS_TIMEOUT_MS = 10_000;

/**
 * One `ps` for the whole host, or `null` when it could not run. `null` is
 * indeterminate: no caller may read it as "no harness process". A `ps` still
 * running after 10 s is killed and reads as `null`.
 */
export async function readProcessTreeSnapshot(): Promise<ProcessTreeSnapshot | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,comm=,args='], {
      encoding: 'utf-8',
      maxBuffer: 8 * 1024 * 1024,
      // PAN-6476: a hung ps is killed (SIGKILL: procps catches SIGTERM); the catch below
      // makes it null, which the tmux adapter reads as `unknown`, still an admitted agent.
      timeout: PS_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    const snapshot = parseProcessTreeSnapshot(String(stdout));
    // A readable process table always holds at least `ps` itself.
    return snapshot.commByPid.size > 0 ? snapshot : null;
  } catch {
    return null;
  }
}

/**
 * BFS-walk the subtree rooted at `rootPid` inside a snapshot. A pid the
 * snapshot does not hold is gone (a clean miss), exactly as `ps -p` exiting 1
 * was before. A non-numeric root is tmux garbage, never confirmed absence.
 */
export function findAgentRuntimePidInSnapshot(
  snapshot: ProcessTreeSnapshot,
  rootPid: string | number,
  harness: RuntimeName = 'claude-code',
): RuntimePidProbeResult {
  const rootStr = String(rootPid);
  if (!/^\d+$/.test(rootStr)) return 'indeterminate';
  const expectedProcessNames = new Set(getHarnessBehavior(harness).processNames);
  const queue: number[] = [Number.parseInt(rootStr, 10)];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const comm = snapshot.commByPid.get(pid) ?? null;
    if (comm !== null && matchesHarnessProcess(comm, expectedProcessNames, harness)) return pid;
    // PAN-3879: codex app-server hosts present as `node` — confirm by args.
    if (isCodexAppServerHost(harness, comm, snapshot.argsByPid.get(pid) ?? null)) return pid;
    const kids = snapshot.childrenByPpid.get(pid);
    if (kids) queue.push(...kids);
  }
  return null;
}

/**
 * Find the active agent runtime in the subtree rooted at `rootPid`. Returns
 * the matching process's pid, null when the tree was cleanly observed to hold
 * no match, or 'indeterminate' when the `ps` snapshot could not be read (an
 * unavailable probe is not evidence of a dead process).
 *
 * pane_pid is the tmux pane's root process, which is bash for work-agent
 * launchers (`bash launcher.sh`) but can be the runtime directly for
 * specialists (`exec claude ...` / `exec pi ...`).
 */
export async function findAgentRuntimePidInSubtree(rootPid: string, harness: RuntimeName = 'claude-code'): Promise<RuntimePidProbeResult> {
  // A non-numeric pid is tmux garbage, not a process tree: no probe runs.
  if (!/^\d+$/.test(rootPid)) return 'indeterminate';
  const snapshot = await readProcessTreeSnapshot();
  if (snapshot === null) return 'indeterminate';
  return findAgentRuntimePidInSnapshot(snapshot, rootPid, harness);
}
