import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** The project name that docker compose gives a compose file; '' when docker cannot tell. */
export async function composeProjectName(composeFile: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('docker', ['compose', '-f', composeFile, 'config', '--format', 'json'], { maxBuffer: 16 * 1024 * 1024 });
    const { name } = JSON.parse(stdout) as { name?: unknown };
    return typeof name === 'string' ? name.trim() : '';
  } catch {
    return '';
  }
}
