/**
 * What the launcher asks about a Chrome helper (PAN-7838, `./chrome.ts`): the empty file
 * `<worker dir>/chrome-helper`, and the arguments Claude Code gets when it is there. The file exists
 * before the first launch, so the first start and every relaunch read the same answer.
 *
 * A leaf module: `skill-overrides/launcher-lines.ts` imports it, so it imports only `./ids.js`.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { isWorkerId, workerDir } from './ids.js';

export function chromeHelperMarker(id: string): string {
  return join(workerDir(id), 'chrome-helper');
}

export function isChromeHelper(id: string | undefined): boolean {
  return id !== undefined && isWorkerId(id) && existsSync(chromeHelperMarker(id));
}

/** `browser_batch` is denied because a batch might run a denied tool. */
const DENIED_CHROME_TOOLS = ['browser_batch', 'javascript_tool', 'read_network_requests', 'read_console_messages', 'gif_creator'];

/** With `=` and commas: the flag takes several values and would swallow the prompt after a space. */
export const CHROME_HELPER_ARGS = `--chrome --disallowedTools=${DENIED_CHROME_TOOLS.map((tool) => `mcp__claude-in-chrome__${tool}`).join(',')}`;
