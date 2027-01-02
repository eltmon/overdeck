/**
 * The processes of a conversation's runtime: find them, and stop what a closed pane left behind.
 * Extracted from conversation-runtime.ts (file-size ceiling, PAN-8476).
 */
import { join } from 'node:path';

import { readLauncherPinnedSessionId } from '../agents/transcript-resolver.js';
import { getOverdeckHome } from '../paths.js';
import { execFileRead } from '../spawn-helper/client.js';
import { findManagedServerPidAsync } from '../tmux-server-pid.js';
import { readWindowsProcesses } from '../windows/process-table.js';
import type { LegacyConversation as Conversation } from './conversations.js';

const PROCESS_CLEANUP_GRACE_MS = 750;
export type ProcessTableRow = {
  pid: number;
  ppid: number;
  args: string;
};
function parseProcessTable(output: string): ProcessTableRow[] {
  return output
    .split('\n')
    .map((line) => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
      if (!match) return null;
      return {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        args: match[3] ?? '',
      };
    })
    .filter((row): row is ProcessTableRow => row !== null && Number.isFinite(row.pid) && Number.isFinite(row.ppid));
}
export async function readProcessTable(platform: NodeJS.Platform = process.platform): Promise<ProcessTableRow[]> {
  if (platform === 'win32') return await readWindowsProcesses();
  const { stdout } = await execFileRead('ps', ['-eo', 'pid=,ppid=,args='], {
    encoding: 'utf-8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return parseProcessTable(stdout);
}
function collectProcessTree(rootPids: number[], rows: ProcessTableRow[]): number[] {
  const childrenByParent = new Map<number, number[]>();
  for (const row of rows) {
    const children = childrenByParent.get(row.ppid) ?? [];
    children.push(row.pid);
    childrenByParent.set(row.ppid, children);
  }
  const seen = new Set<number>();
  const ordered: number[] = [];
  const visit = (pid: number) => {
    if (seen.has(pid) || pid === process.pid) return;
    seen.add(pid);
    for (const child of childrenByParent.get(pid) ?? []) visit(child);
    ordered.push(pid);
  };
  for (const pid of rootPids) visit(pid);
  return ordered;
}
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function terminatePids(pids: number[]): Promise<void> {
  if (pids.length === 0) return;
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
    }
  }
  await new Promise((resolve) => setTimeout(resolve, PROCESS_CLEANUP_GRACE_MS));
  for (const pid of pids) {
    if (!isProcessAlive(pid)) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
    }
  }
}
/** A shell that runs a script: `bash <script>`, also in quotes, with options, or inside another command line. */
const SHELL_BEFORE_SCRIPT = /(?:^|[\s"'\\/])(?:bash|sh|zsh)(?:\.exe)?["']?\s+(?:-\S+\s+)*["']?$/i;

export function conversationRuntimeRootPids(conv: Conversation, rows: ProcessTableRow[], extraSessionIds: readonly string[] = [], serverPid?: number, platform: NodeJS.Platform = process.platform): number[] {
  // Git Bash may write the path of the launcher with either slash.
  const plain = (text: string) => (platform === 'win32' ? text.replaceAll('\\', '/') : text);
  const launcherScript = plain(join(getOverdeckHome(), 'conversations', conv.tmuxSession, 'launcher.sh'));
  // An editor that has the launcher open names it too, and must live on.
  const runsLauncher = (args: string) => args.split(launcherScript).slice(0, -1).some((before) => SHELL_BEFORE_SCRIPT.test(before));
  const sessionIds = new Set([conv.claudeSessionId, ...extraSessionIds].map((id) => id?.trim()).filter((id): id is string => !!id));
  const sessionNeedles = [...sessionIds].flatMap((id) => [`--resume ${id}`, `--session-id ${id}`]);
  return rows
    .filter((row) => {
      if (row.pid === process.pid) return false;
      if (serverPid !== undefined && row.pid === serverPid) return false;
      if (runsLauncher(plain(row.args))) return true;
      return sessionNeedles.some((needle) => row.args.includes(needle));
    })
    .map((row) => row.pid);
}
export async function killConversationRuntimeProcesses(conv: Conversation): Promise<void> {
  const rows = await readProcessTable();
  const [pinned, serverPid] = await Promise.all([readLauncherPinnedSessionId(conv.tmuxSession), findManagedServerPidAsync(rows)]); // PAN-2652: the cmdline keeps the launched id after fork adoption
  const pids = collectProcessTree(conversationRuntimeRootPids(conv, rows, pinned ? [pinned] : [], serverPid), rows);
  await terminatePids(pids);
}
