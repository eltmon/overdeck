import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Resolve the default cwd used when no project is selected — the "devroot"
 * fallback. Prefers `~/Projects` if it exists, otherwise the user's home
 * directory.
 *
 * Replaces the deprecated `sync.devroot` config (PAN-1201) for the runtime
 * code paths that still need a sensible default working directory:
 *
 * - New conversations created without a `projectKey` (conversations.ts)
 * - The global editor-launcher in the dashboard top bar (PanOpenInPicker)
 */
export function getDefaultCwd(): string {
  const candidate = join(homedir(), 'Projects');
  return existsSync(candidate) ? candidate : homedir();
}

/**
 * The folder of a new conversation for which the person chose neither a project nor a folder (PAN-8322).
 *
 * On Windows `~/Projects` is made when it is missing. Codex's sandbox there refuses every write in the whole
 * profile and works in an ordinary folder. Without the folder the profile stays the answer.
 */
export async function newConversationFolder(platform: NodeJS.Platform = process.platform): Promise<string> {
  const found = getDefaultCwd();
  if (platform !== 'win32' || found !== homedir()) return found;
  const projects = join(found, 'Projects');
  return mkdir(projects, { recursive: true }).then(() => projects, () => found);
}
