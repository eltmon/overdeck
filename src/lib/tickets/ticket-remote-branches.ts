import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type GitExec = (args: string[], options: { cwd: string; timeout: number }) => Promise<{ stdout: string }>;

const REF_LINE = /^([0-9a-f]{40}|[0-9a-f]{64})\trefs\/heads\/(.+)$/;

export function parseLsRemoteHeads(stdout: string): string[] {
  const names = new Set<string>();
  for (const line of stdout.split('\n')) {
    const match = REF_LINE.exec(line.trimEnd());
    if (match) names.add(match[2]!);
  }
  return [...names].sort();
}

async function defaultGitExec(args: string[], options: { cwd: string; timeout: number }): Promise<{ stdout: string }> {
  return execFileAsync('git', args, {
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
  const { stdout } = await exec(['ls-remote', '--heads', 'origin'], { cwd: repoPath, timeout: timeoutMs });
  return parseLsRemoteHeads(stdout);
}
