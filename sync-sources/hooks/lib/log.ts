/** PAN-8130: one line in a file under `<OVERDECK_HOME>/logs`. */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { localTimestamp, type HookContext } from './context.js';

export function appendLog(ctx: HookContext, file: string, text: string): void {
  const dir = join(ctx.overdeckHome, 'logs');
  const line = `[${localTimestamp(ctx.now())}] ${text}\n`;
  try {
    appendFileSync(join(dir, file), line);
  } catch {
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, file), line);
    } catch {
      // No log is no reason to stop a tool call.
    }
  }
}
