/**
 * `pan bot rule` (PAN-8192): the rules that give a managed bot work at a time or for an event, through the `/api/managed-bots/.../rules` routes.
 *
 * Every rule is saved as a draft, and every edit makes it one again. The shell cannot confirm a rule: `enable` shows what there is
 * to confirm and where, because only the operator's own sign-in counts. Each change sends the version it read. See cli/bot.mdx.
 */
import { randomUUID } from 'node:crypto';

import type { ManagedBotEntry, ManagedBotRule, ManagedBotRuleDetail, ManagedBotRuleFields, ManagedBotRulePreview, ManagedBotRuleRoom } from '@overdeck/contracts';

import { formatDisplayCost } from '../../lib/currency/display.js';
import { findBot, table } from './bot-managed.js';
import { type BotCliDeps, callBot } from './bot-shared.js';

export interface BotRuleOptions {
  name?: string;
  task?: string;
  once?: string;
  every?: string;
  hourly?: boolean;
  daily?: string;
  weekdays?: string;
  weekly?: string;
  cron?: string;
  timeZone?: string;
  on?: string;
  event?: string[];
  actor?: string[];
  branch?: string[];
  project?: string;
  precheck?: string;
  allow?: string[];
  clearAllow?: boolean;
  newChat?: boolean;
  home?: boolean;
  chat?: string;
  room?: string;
  preview?: boolean;
  json?: boolean;
}
export type BotRuleAction = 'enable' | 'pause' | 'run' | 'remove' | 'cancel' | 'rerun';

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MINUTES_IN: Record<string, number> = { m: 1, h: 60, d: 1440 };

/** The trigger the options name, undefined for none, or why they name no single one. */
export function triggerOf(options: BotRuleOptions): Record<string, unknown> | string | undefined {
  const { once, every, hourly, daily, weekdays, weekly, cron, timeZone, on, event, actor, branch } = options;
  const zone = timeZone === undefined ? {} : { timeZone };
  const named: (Record<string, unknown> | string)[] = [];
  if (once !== undefined) named.push({ kind: 'once', at: once });
  if (every !== undefined) {
    const [, count, unit] = /^(\d{1,5})([mhd])$/.exec(every) ?? [];
    named.push(unit === undefined ? '--every is a number with m, h or d, such as 6h' : { kind: 'interval', minutes: Number(count) * MINUTES_IN[unit]! });
  }
  if (hourly) named.push({ kind: 'hourly', ...zone });
  if (daily !== undefined) named.push({ kind: 'daily', time: daily, ...zone });
  if (weekdays !== undefined) named.push({ kind: 'weekdays', time: weekdays, ...zone });
  if (weekly !== undefined) {
    const [day = '', time = ''] = weekly.trim().split(/\s+/);
    const name = day.slice(0, 3).toLowerCase();
    named.push(!DAYS.includes(name) || time === '' ? '--weekly is a day and a time, such as "fri 16:00"' : { kind: 'weekly', day: name, time, ...zone });
  }
  if (cron !== undefined) named.push({ kind: 'cron', cron, ...zone });
  if (on !== undefined) named.push({ kind: 'event', source: on, ...(event?.length && { events: event }), ...(actor?.length && { actors: actor }), ...(branch?.length && { branches: branch }) });
  if (named.length > 1) return 'Name one time or event only: --once, --every, --hourly, --daily, --weekdays, --weekly, --cron or --on.';
  if (on === undefined && (event?.length || actor?.length || branch?.length)) return '--event, --actor and --branch need --on beside them, such as --on github.';
  if (named.length === 0 && timeZone !== undefined) return '--time-zone needs a time beside it, such as --daily 09:00.';
  return named[0];
}

/** The fields the options name, or why they cannot be read. */
function fieldsOf(options: BotRuleOptions): Record<string, unknown> | string {
  const { name, task, project, precheck, allow, clearAllow, newChat, home, chat, room } = options;
  const trigger = triggerOf(options);
  if (typeof trigger === 'string') return trigger;
  const [, door, key] = /^(slack|google-chat):(.+)$/.exec(room ?? '') ?? [];
  if (room !== undefined && key === undefined) return '--room is a chat and a thread, as `pan bot rule rooms` lists them, such as slack:T1|C1-1700000000.000100.';
  const places = [newChat && { kind: 'new' }, home && { kind: 'home' }, chat !== undefined && { kind: 'chat', chat }, room !== undefined && { kind: 'room', door, key }].filter(Boolean);
  if (places.length > 1) return 'Name one place only: --home, --new-chat, --chat or --room.';
  let check: unknown;
  if (precheck !== undefined) {
    try {
      check = precheck === 'none' ? null : JSON.parse(precheck);
    } catch {
      return '--precheck is JSON, such as \'{"kind":"issue","issue":"PAN-12","states":["in-progress"]}\', or none';
    }
  }
  const fields = { name, trigger, task, project, precheck: check, actions: clearAllow ? [] : allow?.length ? allow : undefined, destination: places[0] };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function describePreview(deps: BotCliDeps, fields: ManagedBotRuleFields, preview: ManagedBotRulePreview): void {
  const line = (label: string, value: string) => deps.stdout(`${`${label}:`.padEnd(11)}${value}`);
  line('When', preview.when);
  const isEvent = fields.trigger.kind === 'event';
  if (!isEvent) line('Next', preview.nextFires.map(({ local }) => local).join('; ') || 'never');
  if (preview.precheck !== null) line('Only if', preview.precheck);
  line('May', preview.actions.join('; '));
  line('Answers in', `${preview.destination.label} (read by ${preview.destination.readers.join(', ') || 'nobody'})`);
  line('Project', fields.projectKey ?? 'none');
  line('Agent', `${preview.runtime.harness} · ${preview.runtime.model} · effort ${preview.runtime.effort}`);
  const { runsPerWeek, usdPerRun } = preview.cost;
  line('Cost', `${runsPerWeek === null ? (isEvent ? 'runs as often as it happens' : 'runs once') : `about ${Number(runsPerWeek.toFixed(1))} runs a week`}, ${usdPerRun === null ? 'cost of a run not known yet' : `about ${formatDisplayCost(usdPerRun)} each so far`}`);
  line('Task', fields.task);
}

function describe(deps: BotCliDeps, { rule, preview, runs }: ManagedBotRuleDetail): void {
  const line = (label: string, value: string) => deps.stdout(`${`${label}:`.padEnd(11)}${value}`);
  line('Rule', rule.name);
  line('Id', rule.id);
  line('Bot', rule.botName);
  line('For', rule.owner.label);
  line('State', rule.state === 'draft' ? 'draft, not confirmed' : rule.state);
  line('Version', String(rule.version));
  describePreview(deps, rule, preview);
  if (runs.length > 0) {
    deps.stdout('Last runs:');
    for (const { id, dueAt, state, reason, delivery } of runs.slice(0, 5)) {
      deps.stdout(`  ${dueAt}  ${state}  ${id}${reason === null ? '' : `: ${reason}`}`);
      if (delivery !== null) deps.stdout(`    Answer to ${delivery.to}: ${delivery.state}${delivery.reason === null ? '' : `. ${delivery.reason}`}`);
    }
  }
}

async function printRule(deps: BotCliDeps, response: Response | 1, done: string | null, json: boolean | undefined): Promise<number> {
  if (response === 1) return 1;
  const detail = await response.json() as ManagedBotRuleDetail;
  if (json) deps.stdout(JSON.stringify(detail, null, 2));
  else {
    if (done !== null) deps.stdout(done);
    describe(deps, detail);
  }
  return 0;
}

const WHERE = 'It does nothing until you confirm it on the Bots page of the dashboard, under Rules.';
const ruleUrl = (id: string): string => `/api/managed-bots/rules/${encodeURIComponent(id)}`;

async function readRule(deps: BotCliDeps, id: string): Promise<ManagedBotRuleDetail | 1> {
  const response = await callBot(deps, ruleUrl(id), { method: 'GET' });
  return response === 1 ? 1 : await response.json() as ManagedBotRuleDetail;
}

export async function runBotRuleList(deps: BotCliDeps, options: { bot?: string; json?: boolean }): Promise<number> {
  let query = '';
  if (options.bot !== undefined) {
    const bot = await findBot<ManagedBotEntry>(deps, options.bot, true);
    if (bot === 1) return 1;
    query = `?bot=${bot.id}`;
  }
  const response = await callBot(deps, `/api/managed-bots/rules${query}`, { method: 'GET' });
  if (response === 1) return 1;
  const { rules } = await response.json() as { rules: ManagedBotRule[] };
  if (options.json) deps.stdout(JSON.stringify(rules, null, 2));
  else if (rules.length === 0) deps.stdout('No rules. Add one with: pan bot rule add <bot> --name <name> --task <text> --daily 09:00');
  else table(deps, ['NAME', 'BOT', 'STATE', 'NEXT', 'LAST RUN', 'ID'], rules.map((rule) => [rule.name.split('\n')[0]!, rule.botName, rule.state, rule.nextFireAt ?? '-', rule.lastRun?.state ?? '-', rule.id]));
  return 0;
}

export async function runBotRuleShow(deps: BotCliDeps, id: string, options: { json?: boolean }): Promise<number> {
  return printRule(deps, await callBot(deps, ruleUrl(id), { method: 'GET' }), null, options.json);
}

export async function runBotRuleAdd(deps: BotCliDeps, name: string, options: BotRuleOptions): Promise<number> {
  const fields = fieldsOf(options);
  if (typeof fields === 'string') {
    deps.stderr(fields);
    return 1;
  }
  const bot = await findBot<ManagedBotEntry>(deps, name, true);
  if (bot === 1) return 1;
  const path = `/api/managed-bots/${bot.id}/rules`;
  if (!options.preview) return printRule(deps, await callBot(deps, path, { method: 'POST', body: { ...fields, operationId: randomUUID() } }), `Saved as a draft. ${WHERE}`, options.json);
  const response = await callBot(deps, `${path}/preview`, { method: 'POST', body: fields });
  if (response === 1) return 1;
  const shown = await response.json() as { fields: ManagedBotRuleFields; preview: ManagedBotRulePreview };
  if (options.json) deps.stdout(JSON.stringify(shown, null, 2));
  else {
    deps.stdout('Nothing was saved. This rule would be:');
    describePreview(deps, shown.fields, shown.preview);
  }
  return 0;
}

export async function runBotRuleEdit(deps: BotCliDeps, id: string, options: BotRuleOptions): Promise<number> {
  const fields = fieldsOf(options);
  if (typeof fields === 'string' || Object.keys(fields).length === 0) {
    deps.stderr(typeof fields === 'string' ? fields : 'Nothing to change: pass at least one option, such as --task or --daily.');
    return 1;
  }
  const before = await readRule(deps, id);
  if (before === 1) return 1;
  const response = await callBot(deps, `${ruleUrl(id)}/change`, { method: 'POST', body: { ...fields, action: 'edit', version: before.rule.version, operationId: randomUUID() } });
  return printRule(deps, response, `Changed. ${WHERE}`, options.json);
}

/** The threads of connected chats a rule can answer in. */
export async function runBotRuleRooms(deps: BotCliDeps, options: { json?: boolean }): Promise<number> {
  const response = await callBot(deps, '/api/managed-bots/rules/rooms', { method: 'GET' });
  if (response === 1) return 1;
  const { rooms } = await response.json() as { rooms: ManagedBotRuleRoom[] };
  if (options.json) deps.stdout(JSON.stringify(rooms, null, 2));
  else if (rooms.length === 0) deps.stdout('No threads. Write to Overdeck in Slack or Google Chat first; then the thread is here.');
  else table(deps, ['WHERE', 'ABOUT', 'PROJECT', 'LAST USED', 'ROOM'], rooms.map((room) => [room.label, room.about ?? '-', room.projectKey ?? '-', room.usedAt, `${room.door}:${room.key}`]));
  return 0;
}

const DONE: Record<BotRuleAction, string> = { enable: 'Switched on.', pause: 'Paused.', run: 'It runs now.', rerun: 'It runs once more.', cancel: 'Stopped.', remove: 'Removed.' };

export async function runBotRuleAction(deps: BotCliDeps, id: string, action: BotRuleAction, options: { json?: boolean }, run?: string): Promise<number> {
  const before = await readRule(deps, id);
  if (before === 1) return 1;
  if (action === 'enable' && before.rule.state !== 'enabled') {
    describe(deps, before);
    deps.stderr(`The shell cannot confirm a rule. ${WHERE}`);
    return 1;
  }
  const response = await callBot(deps, `${ruleUrl(id)}/change`, { method: 'POST', body: { action, version: before.rule.version, operationId: randomUUID(), ...(run !== undefined && { run }), ...(action === 'enable' ? { digest: '' } : {}) } });
  if (action !== 'remove' || response === 1) return printRule(deps, response, DONE[action], options.json);
  deps.stdout(options.json ? JSON.stringify({ removed: true }) : `Removed ${before.rule.name}.`);
  return 0;
}
