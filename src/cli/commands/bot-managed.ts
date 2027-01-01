/**
 * `pan bot create|list|show|edit|pause|resume|archive|restore` (PAN-8186): the managed bots of this
 * Overdeck, through the `/api/managed-bots` routes. `list` and `show` also cover connected bots.
 *
 * A bot is named by its id, `@handle`, handle or name, optionally after `<computer>/`. The dashboard
 * resolves it and refuses a name that fits more than one bot. Every change sends the revision it
 * read and a fresh operation id, so an edit made in between is never overwritten. Saving a bot
 * starts nothing. See cli/bot.mdx.
 */
import { randomUUID } from 'node:crypto';

import type { BotDirectory, BotDirectoryEntry, ManagedBotEntry } from '@overdeck/contracts';

import { type BotCliDeps, callBot } from './bot-shared.js';

export interface BotFieldOptions {
  handle?: string;
  purpose?: string;
  avatar?: string;
  harness?: string;
  model?: string;
  effort?: string;
  project?: string[];
  skill?: string[];
  json?: boolean;
}
export interface BotCreateOptions extends BotFieldOptions { host?: string }
export interface BotEditOptions extends BotFieldOptions { name?: string; clearProjects?: boolean; clearSkills?: boolean }
export type BotStateAction = 'pause' | 'resume' | 'archive' | 'restore';

const AVAILABILITY: Record<ManagedBotEntry['availability'], string> = {
  available: 'available',
  connecting: 'connecting',
  unavailable: 'unavailable (computer offline)',
  'not-linked': 'unavailable (computer not linked)',
};

export function table(deps: BotCliDeps, header: string[], rows: string[][]): void {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  for (const cells of [header, ...rows]) deps.stdout(cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd());
}

function describe(deps: BotCliDeps, bot: BotDirectoryEntry): void {
  const line = (label: string, value: string) => deps.stdout(`${`${label}:`.padEnd(11)}${value}`);
  line('Bot', bot.kind === 'managed' ? `${bot.name} (@${bot.handle})` : bot.name);
  line('Id', bot.id);
  if (bot.kind === 'connected') {
    line('Kind', 'connected (an external app that signed in)');
    if (bot.product !== null) line('Product', bot.product);
    line('Access', bot.level);
    line('Last used', bot.lastUsedAt ?? 'never');
    return;
  }
  line('Kind', 'managed');
  line('Status', bot.status);
  line('Computer', `${bot.hostLabel} (${bot.hostId}), ${AVAILABILITY[bot.availability]}`);
  line('Agent', `${bot.runtime.harness} · ${bot.runtime.model} · effort ${bot.runtime.effort}`);
  line('Projects', bot.projects.join(', ') || 'none');
  line('Skills', bot.skills.join(', ') || 'none');
  line('In flight', String(bot.inFlight));
  line('Revision', String(bot.revision));
  if (bot.purpose !== '') line('Purpose', bot.purpose);
}

/** The fields the options name; an option that was not given is left out. */
function fieldsOf(options: BotFieldOptions): Record<string, unknown> {
  const { handle, purpose, avatar, harness, model, effort, project, skill } = options;
  const fields = { handle, purpose, avatar, harness, model, effort, projects: project?.length ? project : undefined, skills: skill?.length ? skill : undefined };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/** The environment id of the computer `--host` names, or 1 after printing why there is none. */
async function hostIdOf(deps: BotCliDeps, host: string): Promise<string | 1> {
  const response = await callBot(deps, '/api/fleet/machines', { method: 'GET' });
  if (response === 1) return 1;
  const machines = await response.json() as Array<{ environmentId: string; label: string }>;
  const wanted = host.trim().toLowerCase();
  const byId = machines.filter((machine) => machine.environmentId === wanted);
  const found = byId.length > 0 ? byId : machines.filter((machine) => machine.label.toLowerCase() === wanted);
  if (found.length === 1) return found[0]!.environmentId;
  deps.stderr(found.length === 0 ? `No linked computer is named ${host}.` : `More than one computer is named ${host}; pass its id.`);
  for (const machine of found.length === 0 ? machines : found) deps.stderr(`  ${machine.environmentId}  ${machine.label}`);
  return 1;
}

async function printSaved(deps: BotCliDeps, response: Response | 1, done: string, json: boolean | undefined): Promise<number> {
  if (response === 1) return 1;
  const { bot } = await response.json() as { bot: ManagedBotEntry };
  if (json) {
    deps.stdout(JSON.stringify(bot, null, 2));
    return 0;
  }
  deps.stdout(`${done} ${bot.name} (@${bot.handle}) on ${bot.hostLabel}.`);
  describe(deps, bot);
  return 0;
}

export async function runBotCreate(deps: BotCliDeps, name: string, options: BotCreateOptions): Promise<number> {
  const hostId = options.host === undefined ? undefined : await hostIdOf(deps, options.host);
  if (hostId === 1) return 1;
  const bot = { name, ...(hostId === undefined ? {} : { hostId }), ...fieldsOf(options) };
  const response = await callBot(deps, '/api/managed-bots', { method: 'POST', body: { bot, operationId: randomUUID() } });
  return printSaved(deps, response, 'Created', options.json);
}

export async function runBotList(deps: BotCliDeps, options: { all?: boolean; json?: boolean }): Promise<number> {
  const response = await callBot(deps, '/api/managed-bots', { method: 'GET' });
  if (response === 1) return 1;
  const all = (await response.json() as BotDirectory).bots;
  const bots = options.all ? all : all.filter((bot) => bot.kind === 'connected' || bot.status !== 'archived');
  if (options.json) {
    deps.stdout(JSON.stringify(bots, null, 2));
    return 0;
  }
  if (bots.length === 0) {
    deps.stdout('No bots. Create one with: pan bot create <name>');
    return 0;
  }
  table(deps, ['NAME', 'KIND', 'STATUS', 'COMPUTER', 'AVAILABILITY', 'ID'], bots.map((bot) => bot.kind === 'managed'
    ? [`${bot.name} (@${bot.handle})`, 'managed', bot.status, bot.hostLabel, AVAILABILITY[bot.availability], bot.id]
    : [bot.name, 'connected', '-', '-', '-', bot.id]));
  return 0;
}

export async function findBot<T extends BotDirectoryEntry>(deps: BotCliDeps, bot: string, managedOnly: boolean): Promise<T | 1> {
  const response = await callBot(deps, `/api/managed-bots/find?bot=${encodeURIComponent(bot)}${managedOnly ? '&kind=managed' : ''}`, { method: 'GET' });
  return response === 1 ? 1 : (await response.json() as { bot: T }).bot;
}

export async function runBotShow(deps: BotCliDeps, bot: string, options: { json?: boolean }): Promise<number> {
  const found = await findBot(deps, bot, false);
  if (found === 1) return 1;
  if (options.json) deps.stdout(JSON.stringify(found, null, 2));
  else describe(deps, found);
  return 0;
}

export async function runBotEdit(deps: BotCliDeps, bot: string, options: BotEditOptions): Promise<number> {
  const changes = {
    ...fieldsOf(options),
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.clearProjects ? { projects: [] } : {}),
    ...(options.clearSkills ? { skills: [] } : {}),
  };
  if (Object.keys(changes).length === 0) {
    deps.stderr('Nothing to change: pass at least one option, such as --name or --model.');
    return 1;
  }
  const found = await findBot<ManagedBotEntry>(deps, bot, true);
  if (found === 1) return 1;
  const response = await callBot(deps, `/api/managed-bots/${found.id}`, { method: 'PATCH', body: { changes, revision: found.revision, operationId: randomUUID() } });
  return printSaved(deps, response, 'Changed', options.json);
}

const DONE: Record<BotStateAction, string> = { pause: 'Paused', resume: 'Resumed', archive: 'Archived', restore: 'Restored' };

export async function runBotState(deps: BotCliDeps, bot: string, action: BotStateAction, options: { json?: boolean }): Promise<number> {
  const found = await findBot<ManagedBotEntry>(deps, bot, true);
  if (found === 1) return 1;
  const response = await callBot(deps, `/api/managed-bots/${found.id}/state`, { method: 'POST', body: { action, revision: found.revision, operationId: randomUUID() } });
  return printSaved(deps, response, DONE[action], options.json);
}
