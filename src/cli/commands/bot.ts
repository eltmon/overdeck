/**
 * `pan bot` — send tasks to your connected bots and read their reports
 * (PAN-6364). See cli/bot.mdx.
 *
 * Every verb calls the `/api/bot-tasks` routes PAN-6363 added through
 * `callDashboard`. This module is registered on demand by the `bot` command
 * group, so it imports only types statically; each runner loads inside its
 * action.
 */
import type { Command } from 'commander';

import type { BotCliDeps } from './bot-shared.js';
import type { BotTellOptions } from './bot-tell.js';

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

async function runWith(run: (deps: BotCliDeps) => Promise<number>): Promise<void> {
  const { callDashboard } = await import('./dashboard-call.js');
  const code = await run({
    callDashboard,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    env: process.env,
    cwd: process.cwd(),
    now: () => Date.now(),
  });
  const { exitCli } = await import('../exit.js');
  await exitCli(code);
}

export function registerBotCommands(program: Command): void {
  const bot = program
    .command('bot')
    .description('Send tasks to your connected bots and read their reports (see cli/bot.mdx)');
  bot
    .command('tell <bot> <task>')
    .description('Send a task, with optional files, to a connected bot')
    .option('--file <path>', 'Attach a file; repeat for up to 4 files', collect, [])
    .option('--expires <hours>', 'Hours until the task expires, 1 to 168 (default 168)')
    .option('--from <conversation-or-agent>', 'Who gets the report (default: $OVERDECK_AGENT_ID, then $OVERDECK_CONVERSATION, else the operator)')
    .action((name: string, task: string, options: BotTellOptions) =>
      runWith(async (deps) => (await import('./bot-tell.js')).runBotTell(deps, name, task, options)));
  bot
    .command('tasks')
    .description('List bot tasks with status, bot, sender, age and report summary')
    .option('--bot <bot>', 'Only tasks for this bot: a client id (odc_…) or the name in the BOT column')
    .option('--json', 'Print the tasks as JSON')
    .action((options: { bot?: string; json?: boolean }) =>
      runWith(async (deps) => (await import('./bot-tasks.js')).runBotTasks(deps, options)));
  bot
    .command('task <id>')
    .description('Show one bot task with its full report')
    .option('--json', 'Print the task as JSON')
    .action((id: string, options: { json?: boolean }) =>
      runWith(async (deps) => (await import('./bot-tasks.js')).runBotTask(deps, id, options)));
}
