import { execFileRead } from '../spawn-helper/client.js';
import { throughGitDoor } from '../network/git-network.js';

export type GitExec = (args: string[], options: { cwd: string; timeout: number }) => Promise<{ stdout: string }>;

/**
 * `[^]` (not `.`) so a branch name holding a literal U+2028/U+2029 line separator still matches;
 * only the CRLF `\r` is stripped below, never trimmed broadly, so a trailing NBSP or other
 * whitespace-class Unicode character that git itself allows in a ref name survives.
 */
const REF_LINE = /^([0-9a-f]{40}|[0-9a-f]{64})\trefs\/heads\/([^]+)$/;

export function parseLsRemoteHeads(stdout: string): string[] {
  const names = new Set<string>();
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const match = REF_LINE.exec(line);
    if (match) names.add(match[2]!);
  }
  return [...names].sort();
}

async function defaultGitExec(args: string[], options: { cwd: string; timeout: number }): Promise<{ stdout: string }> {
  return execFileRead('git', args, {
    cwd: options.cwd,
    timeout: options.timeout,
    encoding: 'utf-8',
    maxBuffer: 16 * 1024 * 1024,
  });
}

export async function readRemoteBranches(
  repoPath: string,
  timeoutMs: number,
  exec: GitExec = defaultGitExec,
): Promise<string[]> {
  const args = ['ls-remote', '--heads', 'origin'];
  const { stdout } = await throughGitDoor(repoPath, args, () => exec(args, { cwd: repoPath, timeout: timeoutMs }));
  return parseLsRemoteHeads(stdout);
}
