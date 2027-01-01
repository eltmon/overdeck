/**
 * PAN-8200: how the bots work with the operator: steering, tracking and delegation, for the computer and for one bot. See docs/managed-bots/surfaces.md.
 *
 * A habit fills in what a request leaves out, and nothing else. Only the operator in person changes one, as with a budget, and no bot
 * can: a habit is not asked when a step is allowed, when a budget is checked or when a right is looked up.
 */
import { createHash } from 'node:crypto';

import { managedBotHabitsFrom, type ManagedBotHabitsView, parseManagedBotHabitChoices } from '@overdeck/contracts';

import { getManagedBotHabits, MACHINE_HABITS, saveManagedBotHabits } from '../../../../lib/overdeck/managed-bot-habit-records.js';
import { getManagedBot, managedBotMirrorOf } from '../../../../lib/overdeck/managed-bot-records.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ManagedBotAdmission, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import type { ManagedBotAnswer } from './identity-directory.js';

export interface ManagedBotHabitsService {
  /** `?bot=<id>`, or without one those of the computer. */
  read(credential: DashboardCredential | null, query: URLSearchParams): Promise<ManagedBotAnswer>;
  /** `{ bot, choices, revision, operationId }`. `bot` is null for the computer. */
  save(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
}

const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const UNKNOWN_BOT: ManagedBotAnswer = { status: 404, body: { code: 'unknown-bot', error: 'There is no such bot.' } };

/** A bot that another computer keeps has its habits over there. */
const isHere = (botId: string): boolean => managedBotMirrorOf(botId) === null && getManagedBot(botId) !== null;

function viewOf(botId: string | null): ManagedBotHabitsView {
  const machine = getManagedBotHabits(MACHINE_HABITS);
  if (botId === null) return { ...machine, fallback: managedBotHabitsFrom(), habits: managedBotHabitsFrom(machine.choices) };
  const own = getManagedBotHabits(botId);
  return { ...own, fallback: managedBotHabitsFrom(machine.choices), habits: managedBotHabitsFrom(own.choices, machine.choices) };
}

export function habitsManagedBotSurfaces(admission: Pick<ManagedBotAdmission, 'identify'>, now: () => number = Date.now): ManagedBotHabitsService {
  return {
    async read(credential, query) {
      const caller = await admission.identify({ via: 'credential', credential });
      if (!caller?.own?.includes('view') || caller.parentJobId !== null) return refusals.notAllowed;
      const bot = query.get('bot');
      return bot !== null && !isHere(bot) ? UNKNOWN_BOT : { status: 200, body: viewOf(bot) };
    },

    async save(credential, body) {
      const caller = await admission.identify({ via: 'credential', credential });
      if (!caller?.own?.includes('administer') || caller.parentJobId !== null) return refusals.operatorInPerson;
      const input = objectWith(body, ['bot', 'choices', 'revision', 'operationId']);
      if (!input) return refusals.badRequest('a change has only these fields: bot, choices, revision, operationId');
      const { bot, revision, operationId } = input;
      if (bot !== null && typeof bot !== 'string') return refusals.badRequest('bot must be the id of a bot, or null for the computer');
      if (bot !== null && !isHere(bot)) return UNKNOWN_BOT;
      const choices = parseManagedBotHabitChoices(input['choices']);
      if (!choices) return refusals.badRequest('choices must have steering (wait, now or null), tracking and delegation (true, false or null)');
      if (!Number.isSafeInteger(revision)) return refusals.badRequest('revision must be the revision you looked at, or 0');
      if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
      const fingerprint = createHash('sha256').update(JSON.stringify([bot, revision, choices])).digest('hex');
      const outcome = saveManagedBotHabits(bot ?? MACHINE_HABITS, revision as number, choices, { id: operationId, fingerprint }, now());
      if (outcome.kind === 'operation-reused') return refusals.operationReused;
      if (outcome.kind === 'stale') return { status: 409, body: { code: 'stale-revision', error: 'This was changed on another screen meanwhile. Look at it again.', revision: outcome.revision } };
      return { status: 200, body: { ...viewOf(bot), replayed: outcome.replayed } };
    },
  };
}
