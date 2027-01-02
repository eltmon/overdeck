/**
 * Whether Home is simple or shows everything (PAN-8315).
 *
 * A person's choice wins. Without one the view is simple only while this Overdeck has no project, no
 * tracker and no conversation that began anywhere but in the simple view. A fact that cannot be read
 * counts as present: a wrong simple view would hide work.
 *
 * A tracker is what Overdeck itself stores. The tokens of the shell and a `gh` sign-in do not count, so
 * nothing here may read `process.env` or the resolved config, which already holds the shell's tokens.
 */
import { readFile } from 'node:fs/promises';
import { type HomeView, type HomeViewState, isHomeView } from '@overdeck/contracts';

import { fileTrackerKeys } from '../config-yaml/secret-references.js';
import { parseEnvFile } from '../env-loader.js';
import { readSetupState } from '../github-app-credential-store.js';
import { listProjectsAsync } from '../projects.js';
import { jiraBindingsSnapshot } from '../tracker/jira-bindings.js';
import { TRACKER_VARIABLES, userAccess } from '../user-access.js';
import { getSetting, setSetting } from './control-settings.js';
import { getOverdeckDatabase } from './infra.js';
import { isLongAbsence, newestActivityMs } from './long-absence.js';

/** `app_settings` key; the value is JSON, `{ "view", "at" }`. */
export const HOME_VIEW_CHOICE_SETTING = 'home.view_choice';

export interface HomeViewFacts {
  readonly hasProject: boolean;
  readonly hasTracker: boolean;
  readonly hasOutsideConversation: boolean;
}

export function decideHomeView(facts: HomeViewFacts, choice: HomeViewState['choice']): HomeView {
  if (choice) return choice.view;
  return facts.hasProject || facts.hasTracker || facts.hasOutsideConversation ? 'everything' : 'simple';
}

/** A stored value that does not parse counts as no choice. */
function readChoice(): HomeViewState['choice'] {
  const stored = getSetting(HOME_VIEW_CHOICE_SETTING);
  if (stored === null) return null;
  try {
    const { view, at } = JSON.parse(stored) as { view?: unknown; at?: unknown };
    return isHomeView(view) && typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? { view, at } : null;
  } catch {
    return null;
  }
}

/** True when a conversation has this; `condition` is a constant of this module. */
function hasConversation(condition: string): boolean {
  return getOverdeckDatabase(undefined, { readOnly: true }).prepare(`SELECT 1 FROM conversations WHERE ${condition} LIMIT 1`).get() !== undefined;
}

async function envFileHasTracker(): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(userAccess().envFile, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const values = parseEnvFile(text);
  return TRACKER_VARIABLES.some((name) => Boolean(values[name]));
}

async function hasTracker(): Promise<boolean> {
  return Object.keys(await fileTrackerKeys()).length > 0
    || await envFileHasTracker()
    || await readSetupState() !== 'none'
    || Object.values(jiraBindingsSnapshot().sites).some(({ state }) => state === 'selected');
}

/** Stops at the first fact that decides: every open page makes the server ask this every 5 seconds. */
async function readFacts(): Promise<HomeViewFacts> {
  const none: HomeViewFacts = { hasProject: false, hasTracker: false, hasOutsideConversation: false };
  if ((await listProjectsAsync()).length > 0) return { ...none, hasProject: true };
  if (hasConversation('began_in_simple_view = 0')) return { ...none, hasOutsideConversation: true };
  return { ...none, hasTracker: await hasTracker() };
}

function isLongAway(choice: HomeViewState['choice']): boolean {
  const nowMs = Date.now();
  return isLongAbsence({ lastActivityMs: newestActivityMs(nowMs), choiceMs: choice && Date.parse(choice.at), nowMs });
}

/** Never throws: what cannot be read gives `everything`. */
export async function readHomeViewState(): Promise<HomeViewState> {
  let choice: HomeViewState['choice'] = null;
  let answered = false;
  try {
    choice = readChoice();
    answered = hasConversation('total_tokens > 0');
    const view = choice ? choice.view : decideHomeView(await readFacts(), null);
    return { view, choice, answered, offerSimple: view === 'everything' && isLongAway(choice) };
  } catch (error) {
    console.warn('[home-view] could not be read; Home shows everything:', error instanceof Error ? error.message : error);
    return { view: choice?.view ?? 'everything', choice, answered, offerSimple: false };
  }
}

/** Stores a choice with a new time, also when the view is the same as before. */
export async function writeHomeViewChoice(view: HomeView, now: Date = new Date()): Promise<HomeViewState> {
  setSetting(HOME_VIEW_CHOICE_SETTING, JSON.stringify({ view, at: now.toISOString() }));
  return readHomeViewState();
}

/** Marks a conversation as one that began in the simple view, so it does not end that view. */
export function markBeganInSimpleView(name: string): void {
  getOverdeckDatabase().prepare('UPDATE conversations SET began_in_simple_view = 1 WHERE name = ?').run(name);
}

/** Whether this conversation began in the simple view. */
export function beganInSimpleView(name: string): boolean {
  return getOverdeckDatabase(undefined, { readOnly: true })
    .prepare('SELECT 1 FROM conversations WHERE name = ? AND began_in_simple_view = 1').get(name) !== undefined;
}

/** Whether a conversation from the simple view has ever started, so its first message went out. */
export function simpleViewHasStarted(): boolean {
  return hasConversation('began_in_simple_view = 1 AND awaiting_start IS NULL');
}

/** The successor of a conversation (after `/clear`, or a fork) takes over its mark. */
export function inheritSimpleViewMark(from: string, to: string): void {
  getOverdeckDatabase()
    .prepare('UPDATE conversations SET began_in_simple_view = 1 WHERE name = ? AND EXISTS (SELECT 1 FROM conversations WHERE name = ? AND began_in_simple_view = 1)')
    .run(to, from);
}
