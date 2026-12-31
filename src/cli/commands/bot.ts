/**
 * `pan bot` — send tasks to your connected bots and read their reports
 * (PAN-6364), and keep the managed bots of this Overdeck (PAN-8186). See
 * cli/bot.mdx.
 *
 * Every verb calls the `/api/bot-tasks` or `/api/managed-bots` routes through
 * `callDashboard`. This module is registered on demand by the `bot` command
 * group, so it imports only types statically; each runner loads inside its
 * action.
 */
import type { Command } from 'commander';

import type { BotCreateOptions, BotEditOptions, BotStateAction } from './bot-managed.js';
import type { BotCliDeps } from './bot-shared.js';
import type { BotTellOptions } from './bot-tell.js';

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** The options `create` and `edit` share. */
function withFields(command: Command): Command {
  return command
    .option('--handle <handle>', 'A short name, unique on its computer (default: from the name)')
    .option('--purpose <text>', 'What the bot is for')
    .option('--avatar <avatar>', 'bot, wrench, search, shield, book, rocket, chart or bell')
    .option('--harness <harness>', 'The agent program (default: the one for the model)')
    .option('--model <model>', 'The model (default: the default conversation model)')
    .option('--effort <level>', 'low, medium, high, xhigh or max (default: high)')
    .option('--project <key>', 'A project it may work in; repeat for more', collect, [])
    .option('--skill <name>', 'A skill it may use; repeat for more', collect, [])
    .option('--json', 'Print the bot as JSON');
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
    .description('Create and manage bots, send tasks to your connected bots and read their reports (see cli/bot.mdx)');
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
  withFields(bot.command('create <name>').description('Save a managed bot; starts no session'))
    .option('--host <computer>', 'The computer it runs on: a name or id from pan machines list (default: this one)')
    .action((name: string, options: BotCreateOptions) =>
      runWith(async (deps) => (await import('./bot-managed.js')).runBotCreate(deps, name, options)));
  bot
    .command('list')
    .description('List managed and connected bots')
    .option('--all', 'Include archived bots')
    .option('--json', 'Print the bots as JSON')
    .action((options: { all?: boolean; json?: boolean }) =>
      runWith(async (deps) => (await import('./bot-managed.js')).runBotList(deps, options)));
  bot
    .command('show <bot>')
    .description('Show one bot by id, @handle or name')
    .option('--json', 'Print the bot as JSON')
    .action((name: string, options: { json?: boolean }) =>
      runWith(async (deps) => (await import('./bot-managed.js')).runBotShow(deps, name, options)));
  withFields(bot.command('edit <bot>').description('Change a managed bot; its id and computer stay'))
    .option('--name <name>', 'The new name; the handle stays')
    .option('--clear-projects', 'Take away every project')
    .option('--clear-skills', 'Take away every skill')
    .action((name: string, options: BotEditOptions) =>
      runWith(async (deps) => (await import('./bot-managed.js')).runBotEdit(deps, name, options)));
  const states: [BotStateAction, string][] = [
    ['pause', 'Stop handing work to a managed bot'],
    ['resume', 'Let a paused managed bot take work again'],
    ['archive', 'Retire a managed bot; its profile, handle and task history stay'],
    ['restore', 'Bring an archived managed bot back'],
  ];
  for (const [action, description] of states) {
    bot
      .command(`${action} <bot>`)
      .description(description)
      .option('--json', 'Print the bot as JSON')
      .action((name: string, options: { json?: boolean }) =>
        runWith(async (deps) => (await import('./bot-managed.js')).runBotState(deps, name, action, options)));
  }
}
