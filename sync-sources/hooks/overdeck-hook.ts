/**
 * PAN-8130: Overdeck's Claude Code hooks, one program for all events and all systems.
 *
 *   node overdeck-hook.cjs <Event>               the hook: payload on stdin, answer on stdout
 *   node overdeck-hook.cjs cost-later <session>  the cost run after a burst of tool calls
 *
 * tsdown bundles it to dist/hooks/overdeck-hook.cjs. A hook never breaks Claude Code: whatever goes
 * wrong, it ends with exit code 0 and prints nothing.
 */
import { readSync, writeSync } from 'node:fs';

import { notification } from './events/notification.js';
import { permissionRequest } from './events/permission-request.js';
import { postCompact } from './events/post-compact.js';
import { postToolUse } from './events/post-tool-use.js';
import { postToolUseFailure } from './events/post-tool-use-failure.js';
import { preCompact } from './events/pre-compact.js';
import { preToolUse } from './events/pre-tool-use.js';
import { sessionStart } from './events/session-start.js';
import { stop } from './events/stop.js';
import { subagentStop } from './events/subagent-stop.js';
import { userPromptSubmit } from './events/user-prompt-submit.js';
import { createContext, HOOK_EVENTS, type HookEvent, type HookHandler } from './lib/context.js';
import { runCostLater } from './lib/cost.js';

const HANDLERS: Record<HookEvent, HookHandler> = {
  PreToolUse: preToolUse,
  PostToolUse: postToolUse,
  PostToolUseFailure: postToolUseFailure,
  Stop: stop,
  SubagentStop: subagentStop,
  SessionStart: sessionStart,
  Notification: notification,
  UserPromptSubmit: userPromptSubmit,
  PreCompact: preCompact,
  PostCompact: postCompact,
  PermissionRequest: permissionRequest,
};

const isAgain = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'EAGAIN';

/** All of stdin. Reading it at once is the fast way; a pipe that is not ready yet goes on as a stream. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  const buffer = Buffer.alloc(64 * 1024);
  try {
    for (let size = readSync(0, buffer); size > 0; size = readSync(0, buffer)) chunks.push(Buffer.from(buffer.subarray(0, size)));
  } catch (error) {
    // Windows ends a closed pipe with an EOF error; what came before it counts.
    if (isAgain(error)) for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Writes at once: on Windows, process.exit cuts off a write to a pipe that is still under way. */
function print(text: string): void {
  let rest = Buffer.from(`${text}\n`);
  while (rest.length > 0) {
    try {
      rest = rest.subarray(writeSync(1, rest));
    } catch (error) {
      if (!isAgain(error)) return;
    }
  }
}

async function main([command, sessionId]: readonly string[]): Promise<void> {
  if (command === 'cost-later') return runCostLater(sessionId ?? '', process.env);
  const event = HOOK_EVENTS.find((name) => name === command);
  if (!event) return;
  const output = await HANDLERS[event](await createContext(event, await readStdin()));
  if (output) print(output);
}

main(process.argv.slice(2)).catch(() => undefined).finally(() => process.exit(0));
