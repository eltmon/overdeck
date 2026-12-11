/**
 * One asynchronous child process with input on stdin (PAN-6046 PRD §6, NFR-3): the OS key store
 * commands of os-seal and the system-password verifiers of reauth. Secrets go on stdin only, never
 * in `args`; stderr is discarded; nothing here logs. A run that outlives `timeoutMs` is killed and
 * answers `code: null`. A command that cannot start rejects.
 */
import { spawn } from 'node:child_process';

export interface ProcessResult {
  /** The exit code; null when the process timed out or was killed by a signal. */
  readonly code: number | null;
  readonly stdout: string;
}

export type RunProcess = (
  command: string,
  args: readonly string[],
  stdin: Buffer,
  timeoutMs: number,
) => Promise<ProcessResult>;

export const runProcess: RunProcess = (command, args, stdin, timeoutMs) =>
  new Promise<ProcessResult>((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? null : code, stdout: Buffer.concat(chunks).toString('utf8') });
    });
    // A process that exits before reading its input closes the pipe; that is not our failure.
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin);
  });
