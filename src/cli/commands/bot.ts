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
import type { BotRuleAction, BotRuleOptions } from './bot-rules.js';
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

/** The options `rule add` and `rule edit` share. */
function withRuleFields(command: Command): Command {
  return command
    .option('--name <name>', 'A short name')
    .option('--task <text>', 'What the bot does in each run')
    .option('--once <time>', 'One time, such as 2027-01-31T09:00:00-05:00')
    .option('--every <time>', 'An interval from 60m to 7d, such as 6h')
    .option('--hourly', 'Every hour')
    .option('--daily <time>', 'Every day at this time, such as 09:00')
    .option('--weekdays <time>', 'Monday to Friday at this time')
    .option('--weekly <day-and-time>', 'Once a week, such as "fri 16:00"')
    .option('--cron <expression>', 'Five fields, such as "0 9 * * 1-5"')
    .option('--on <source>', 'Run for the events of github, webhook, chat, mail, calendar or app instead of at a time')
    .option('--event <name>', 'With --on github: what starts it, such as review.approved; repeat for more', collect, [])
    .option('--actor <name>', 'With --on: who can start it, a GitHub login or slack:<id>; repeat for more', collect, [])
    .option('--branch <name>', 'With --on: only this head branch, and feature/* for all that begin so; repeat for more', collect, [])
    .option('--time-zone <zone>', 'The zone of the time, such as America/New_York (default: this computer)')
    .option('--project <key>', 'The project it works on (default: that of the chat)')
    .option('--precheck <json>', 'What has to hold before a run, or none')
    .option('--allow <action>', 'What a run may do beside answering: items, tool.call, issue.start or workers.start; repeat for more', collect, [])
    .option('--home', 'Answer in the Home chat (the default)')
    .option('--new-chat', 'Answer in a new chat for each run')
    .option('--chat <id>', 'Answer in this chat')
    .option('--room <room>', 'Answer in this thread of a connected chat, as `pan bot rule rooms` lists it')
    .option('--json', 'Print the rule as JSON');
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
  const rule = bot.command('rule').description('Give a managed bot work at a time or for an event; a rule runs after you confirm it on the Bots page');
  rule
    .command('list')
    .description('List the rules with their state, next time and last run')
    .option('--bot <bot>', 'Only the rules of this bot')
    .option('--json', 'Print the rules as JSON')
    .action((options: { bot?: string; json?: boolean }) =>
      runWith(async (deps) => (await import('./bot-rules.js')).runBotRuleList(deps, options)));
  rule
    .command('show <rule>')
    .description('Show one rule with its next times, limits, cost and last runs')
    .option('--json', 'Print the rule as JSON')
    .action((id: string, options: { json?: boolean }) =>
      runWith(async (deps) => (await import('./bot-rules.js')).runBotRuleShow(deps, id, options)));
  withRuleFields(rule.command('add <bot>').description('Save a rule as a draft'))
    .option('--preview', 'Show what it would do and save nothing')
    .action((name: string, options: BotRuleOptions) =>
      runWith(async (deps) => (await import('./bot-rules.js')).runBotRuleAdd(deps, name, options)));
  withRuleFields(rule.command('edit <rule>').description('Change a rule; it stands still until you confirm it again'))
    .option('--clear-allow', 'Let a run only read and answer')
    .action((id: string, options: BotRuleOptions) =>
      runWith(async (deps) => (await import('./bot-rules.js')).runBotRuleEdit(deps, id, options)));
  const ruleActions: [BotRuleAction, string][] = [
    ['enable', 'Show what there is to confirm, and where'],
    ['pause', 'Stop a rule until you confirm it again'],
    ['run', 'Run a confirmed rule once now'],
    ['remove', 'Remove a rule; the record of its runs stays'],
  ];
  for (const [action, description] of ruleActions) {
    rule
      .command(`${action} <rule>`)
      .description(description)
      .option('--json', 'Print the rule as JSON')
      .action((id: string, options: { json?: boolean }) =>
        runWith(async (deps) => (await import('./bot-rules.js')).runBotRuleAction(deps, id, action, options)));
  }
  const runActions: [BotRuleAction, string][] = [
    ['cancel', 'Stop one run, or what it still has to send'],
    ['rerun', 'Do a run that is over once more'],
  ];
  for (const [action, description] of runActions) {
    rule
      .command(`${action} <rule> <run>`)
      .description(description)
      .option('--json', 'Print the rule as JSON')
      .action((id: string, run: string, options: { json?: boolean }) =>
        runWith(async (deps) => (await import('./bot-rules.js')).runBotRuleAction(deps, id, action, options, run)));
  }
  rule
    .command('rooms')
    .description('List the threads of connected chats a rule can answer in')
    .option('--json', 'Print the threads as JSON')
    .action((options: { json?: boolean }) =>
      runWith(async (deps) => (await import('./bot-rules.js')).runBotRuleRooms(deps, options)));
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
