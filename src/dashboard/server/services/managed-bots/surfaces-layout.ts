/**
 * PAN-8200: how the operator arranged the bots: folders, order, pins and icons. See docs/managed-bots/surfaces.md.
 *
 * It is kept here and not in a browser, so that the same person finds the same arrangement on every screen and phone. A layout is only
 * an arrangement: it names ids, it is checked for its shape alone, and neither saving nor deleting a folder reaches a bot, a room or a chat.
 *
 * A change names the revision it was made from. When another screen was faster, the answer is 409 `stale-revision` with the layout
 * there is now, and the screen makes the change again on that one.
 */
import { createHash } from 'node:crypto';

import { parseManagedBotLayout } from '@overdeck/contracts';

import { getManagedBotLayout, saveManagedBotLayout } from '../../../../lib/overdeck/managed-bot-layout-records.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ManagedBotAdmission, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import type { ManagedBotAnswer } from './identity-directory.js';

export interface ManagedBotLayoutService {
  /** `ManagedBotLayoutView` of the person who asks. */
  read(credential: DashboardCredential | null): Promise<ManagedBotAnswer>;
  /** `{ layout, revision, operationId }`. */
  save(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
}

const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;

export function layoutManagedBotSurfaces(admission: Pick<ManagedBotAdmission, 'identify'>, now: () => number = Date.now): ManagedBotLayoutService {
  /** The operator, on any of their screens. A session, a bot and a linked computer arrange nothing. */
  async function personOf(credential: DashboardCredential | null, right: 'view' | 'request') {
    const caller = await admission.identify({ via: 'credential', credential });
    return caller?.own?.includes(right) && caller.parentJobId === null ? caller.principal : null;
  }

  return {
    async read(credential) {
      const person = await personOf(credential, 'view');
      return person ? { status: 200, body: getManagedBotLayout(person) } : refusals.notAllowed;
    },

    async save(credential, body) {
      const person = await personOf(credential, 'request');
      if (!person) return refusals.notAllowed;
      const input = objectWith(body, ['layout', 'revision', 'operationId']);
      if (!input) return refusals.badRequest('a change has only these fields: layout, revision, operationId');
      const { revision, operationId } = input;
      if (!Number.isSafeInteger(revision)) return refusals.badRequest('revision must be the revision of the layout you looked at, or 0');
      if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
      const layout = parseManagedBotLayout(input['layout']);
      if (typeof layout === 'string') return refusals.badRequest(layout);
      const fingerprint = createHash('sha256').update(JSON.stringify([revision, layout])).digest('hex');
      const outcome = saveManagedBotLayout(person, revision as number, layout, { id: operationId, fingerprint }, now());
      if (outcome.kind === 'operation-reused') return refusals.operationReused;
      if (outcome.kind === 'stale') return { status: 409, body: { code: 'stale-revision', error: 'Your bots were arranged on another screen meanwhile.', ...outcome.view } };
      return { status: 200, body: { ...outcome.view, replayed: outcome.replayed } };
    },
  };
}
