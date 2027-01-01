/**
 * Does an installed program start? (PAN-8238)
 *
 * A file at its place is no proof: npm first puts a small text file where the program goes and
 * replaces it at the end, and on Windows every file passes the check for the exec bit. So an
 * install that was cut off looks complete until somebody starts it.
 */
import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const LIMIT_MS = 20_000;

/**
 * How a `<program> --version` call runs: without a window on Windows, and there for as long as
 * Microsoft Defender may take to read a large program at its first start (PAN-8322).
 */
export function versionCall(timeout: number, platform: NodeJS.Platform = process.platform): { timeout: number; windowsHide: true } {
  return { timeout: platform === 'win32' ? LIMIT_MS : timeout, windowsHide: true };
}

/** The files that started, by real path, size and time of change. A waiting conversation asks every 3 s. */
const started = new Set<string>();

/**
 * Runs `<path> --version`. False when it cannot be started or ends with an error. No answer within
 * the limit counts as a start, because Microsoft Defender can slow the first one down that much;
 * only an exit with 0 is kept.
 */
export async function programStarts(path: string, limitMs = LIMIT_MS): Promise<boolean> {
  try {
    const file = await realpath(path);
    const { size, mtimeMs } = await stat(file);
    const key = JSON.stringify([file, size, mtimeMs]);
    if (started.has(key)) return true;
    await execFileAsync(path, ['--version'], { timeout: limitMs, killSignal: 'SIGKILL', windowsHide: true });
    started.add(key);
    return true;
  } catch (error) {
    return (error as { killed?: boolean }).killed === true;
  }
}
