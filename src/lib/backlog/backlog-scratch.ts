/**
 * PAN-1999 WI-5: the sequencer's scratch files in a project's backlog dir.
 *
 * - `.gitignore` keeps the scratch files out of git in every project, not only
 *   repos whose root `.gitignore` happens to list them (FR-10).
 * - `bodies/<ISSUE-ID>.md` holds each open issue's body inside the
 *   untrusted-text envelope, written from the dashboard's issue read model, so
 *   the sequencer reads bodies from files on any tracker instead of `gh` (FR-8, D-6).
 *
 * Async `node:fs/promises` only: the auto-trigger and the regenerate route run
 * this inside the dashboard server (NFR-2).
 */
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RALLY_ID } from '../issue-id-pattern.js';

export const BACKLOG_GITIGNORE = [
  'manifest.json', 'examined-manifest.json', 'order-key.txt', 'examined-order-key.txt', 'sequence-result.json', 'bodies/',
].join('\n') + '\n';

/** Only a plain issue id becomes a file name, so no path separator reaches the file system. */
const BODY_FILE_ID_RE = new RegExp(`^(?:${RALLY_ID}|[A-Z0-9]+-\\d+)$`, 'i');

async function writeIfChanged(path: string, content: string): Promise<void> {
  const current = await readFile(path, 'utf-8').catch(() => null);
  if (current !== content) await writeFile(path, content, 'utf-8');
}

/** Write `<backlogDir>/.gitignore` when it is missing or differs. */
export async function ensureBacklogGitignore(backlogDir: string): Promise<void> {
  await mkdir(backlogDir, { recursive: true });
  await writeIfChanged(join(backlogDir, '.gitignore'), BACKLOG_GITIGNORE);
}

/**
 * Write `bodies/<ID>.md` for every entry (only when its content differs) and
 * delete the `bodies/*.md` files of ids that are not in `entries`.
 */
export async function writeIssueBodies(
  bodiesDir: string,
  entries: ReadonlyArray<{ id: string; body: string }>,
): Promise<void> {
  await mkdir(bodiesDir, { recursive: true });
  const keep = new Set<string>();
  for (const { id, body } of entries) {
    if (!BODY_FILE_ID_RE.test(id)) continue;
    const name = `${id}.md`;
    keep.add(name);
    await writeIfChanged(join(bodiesDir, name), body);
  }
  for (const name of await readdir(bodiesDir)) {
    if (name.endsWith('.md') && !keep.has(name)) await rm(join(bodiesDir, name), { force: true });
  }
}
