/**
 * The running processes on Windows, which has no `ps` (PAN-8476).
 *
 * Windows never gives an orphan a new parent, and it uses process numbers again. So the recorded parent of an old
 * process can be a new, unrelated one, and who stops a process with its children would stop a stranger too. A parent
 * that is younger than its child is therefore no parent here.
 */
import { execFileRead } from '../spawn-helper/client.js';

export interface WindowsProcessRow { pid: number; ppid: number; args: string }

const TIMEOUT_MS = 15_000;

const SCRIPT = [
  "$ErrorActionPreference='Stop'",
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  'ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | ForEach-Object { @{'
    + ' pid=$_.ProcessId; ppid=$_.ParentProcessId; args=[string]$_.CommandLine;'
    + ' started=$(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc().ToString() } else { \'\' }) } })',
].join('; ');

/** The answer of the script above: a list, also for one process. */
export function parseWindowsProcesses(json: string): WindowsProcessRow[] {
  const rows = JSON.parse(json) as { pid: number; ppid: number; args: string; started: string }[];
  const startedAt = new Map(rows.map(({ pid, started }) => [pid, started ? BigInt(started) : null]));
  return rows.map(({ pid, ppid, args }) => {
    const own = startedAt.get(pid);
    const parent = startedAt.get(ppid);
    const isParent = own != null && parent != null && parent <= own;
    return { pid, ppid: isParent ? ppid : 0, args };
  });
}

export async function readWindowsProcesses(read: typeof execFileRead = execFileRead): Promise<WindowsProcessRow[]> {
  const root = process.env['SystemRoot'] ?? 'C:\\Windows';
  const { stdout } = await read(
    `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', SCRIPT],
    { encoding: 'utf-8', maxBuffer: 32 * 1024 * 1024, timeout: TIMEOUT_MS, windowsHide: true },
  );
  return parseWindowsProcesses(stdout);
}
