/**
 * `pan machines add-sprite` and `pan machines sprite-token` (PAN-5838 WI-9, FR-1, FR-9).
 *
 *   pan machines add-sprite [--project <key>] [--message <text>] [--model <id>] [--effort <level>] [--json]
 *   pan machines sprite-token --stdin
 *
 * `add-sprite` asks the running dashboard (`POST /api/machines/sprites`) to
 * start a Fly Sprite that runs `pan serve`, link it one way from here, and
 * optionally clone a project and start a Claude Code conversation on it. Like
 * `add-fly` it posts with `node:http` and no client timeout, because the
 * dashboard does the whole flow in one request.
 *
 * `sprite-token --stdin` stores a Sprites API token (for example one an agent
 * got through `request_secret`) in `${OVERDECK_HOME}/sprite-token.json` with
 * mode 0600. The token is read from stdin only, never from an argument, and is
 * never printed.
 */
import type { Command } from 'commander';

import { fail, NEEDS_PAN_UP, NOT_RUNNING } from './machines-call.js';
import { postWithoutTimeout } from './machines-fly.js';

export interface AddSpriteOptions {
  project?: string;
  message?: string;
  model?: string;
  effort?: string;
  json?: boolean;
}

interface AddSpriteResponse {
  link: { label: string };
  record: { label: string; spriteName: string; url: string };
  conversation?: { environmentId: string; name: string; path: string };
}

export async function runMachinesAddSprite(options: AddSpriteOptions): Promise<void> {
  const body: Record<string, unknown> = {};
  if (options.project) body.projectKey = options.project;
  if (options.message !== undefined) body.message = options.message;
  if (options.model) body.model = options.model;
  if (options.effort) body.effort = options.effort;

  const { getDashboardApiUrl } = await import('../../lib/config.js');
  const base = getDashboardApiUrl();
  if (!options.json) console.log('Starting a Sprite; this takes a few minutes (longer with a project clone)...');
  const outcome = await postWithoutTimeout(base, '/api/machines/sprites', body);
  if ('unreachable' in outcome) return fail(NOT_RUNNING);
  if (outcome.status === 401) return fail(NEEDS_PAN_UP);
  if (outcome.status !== 201) {
    const error = outcome.json as { error?: unknown; message?: unknown } | null;
    const reason = typeof error?.message === 'string' ? error.message : typeof error?.error === 'string' ? error.error : `HTTP ${outcome.status}`;
    return fail(`pan machines add-sprite failed: ${reason}`);
  }

  const result = outcome.json as AddSpriteResponse;
  if (options.json) {
    console.log(JSON.stringify(result));
    return;
  }
  console.log(`Linked ${result.record.label} (Sprite ${result.record.spriteName}, ${result.record.url})`);
  if (result.conversation) console.log(`Open: ${base}${result.conversation.path}`);
  console.log('`pan machines list` shows its state; `pan machines unlink` destroys it.');
}

/** Read all of `stream` as UTF-8. */
async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
  return text;
}

export async function runMachinesSpriteToken(
  options: { stdin?: boolean },
  io: { stdin: NodeJS.ReadableStream } = { stdin: process.stdin },
): Promise<void> {
  if (!options.stdin) {
    return fail('Usage: <command that prints the token> | pan machines sprite-token --stdin\nThe token is read from stdin only, so it never appears in your shell history or process list.');
  }
  const token = (await readAll(io.stdin)).trim();
  if (!token) return fail('pan machines sprite-token: stdin was empty; pipe the Sprites API token into it.');

  const [{ loadConfig }, { DEFAULT_SPRITES_ORG, saveSpriteToken, spriteTokenPath }] = await Promise.all([
    import('../../lib/config.js'),
    import('../../lib/remote/sprites-token.js'),
  ]);
  const org = (await loadConfig()).remote?.sprites?.org ?? DEFAULT_SPRITES_ORG;
  await saveSpriteToken(token, org);
  console.log(`Saved the Sprites token for organization ${org} to ${spriteTokenPath()} (mode 600).`);
}

export function registerMachinesSpritesCommands(machines: Command): void {
  machines
    .command('add-sprite')
    .description('Start a Fly Sprite that runs Overdeck, link it from here, and optionally start a Claude Code conversation on it')
    .option('--project <key>', 'Clone this project onto the Sprite (GitHub projects only)')
    .option('--message <text>', 'Start a Claude Code conversation with this first message (needs --project)')
    .option('--model <id>', 'Model for the conversation')
    .option('--effort <level>', 'Reasoning effort for the conversation')
    .option('--json', 'Print { link, record, conversation? } as JSON')
    .action((options: AddSpriteOptions) => runMachinesAddSprite(options));
  machines
    .command('sprite-token')
    .description('Store a Sprites API token read from stdin (mode 600); it is never printed')
    .option('--stdin', 'Read the token from stdin')
    .action((options: { stdin?: boolean }) => runMachinesSpriteToken(options));
}
