/**
 * Write an agent launcher script atomically. Every agent shares a fixed `launcher.sh` path inside
 * its agent dir, and spawn/resume/restart paths can overlap (e.g. a Deacon recovery racing a
 * manual restart). Writing in place lets one path read a half-written script; write to a unique
 * temp file then rename (atomic on the same filesystem).
 *
 * PAN-5720: a launcher can hold provider keys, so the temp file is created 0700 and the rename
 * replaces any older, more open file: new content never appears under an old 0755 mode.
 *
 * A leaf module (fs and crypto only), so runtimes can import it without import cycles.
 */
import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';

export async function writeLauncherScriptAtomic(launcherScript: string, content: string): Promise<void> {
  const tmp = `${launcherScript}.${randomUUID()}.tmp`;
  await writeFile(tmp, content, { mode: 0o700 });
  await rename(tmp, launcherScript);
}
