/**
 * PAN-8195: a role of a Discord server that may ask a named bot. See docs/managed-bots/messengers.md.
 *
 * The operator names a role like a person (`routes-setup.ts`), so the role has a grant at the bot: view, request and reply, and never
 * approve. Nobody acts as a role. Whoever has it gets a grant of their own when they write, which came from the one of the role
 * (`parentId`). That happens only after Discord said just now that they have it, and when they do not have it any more, their grant
 * ends before the message is looked at. It also ends with the grant of the role, and by itself after a day without a look.
 */
import { randomBytes } from 'node:crypto';

import type { ManagedBotGrant, ManagedBotMessengerPerson } from '@overdeck/contracts';

import { extendManagedBotGrant, insertManagedBotGrant, listLiveManagedBotGrants, liveManagedBotGrant, managedBotAuthorityDatabase, revokeManagedBotGrant } from '../../../../lib/overdeck/managed-bot-authority-records.js';
import type { ManagedBotMessengerRef } from '../../../../lib/overdeck/managed-bot-messenger-records.js';
import { managedBotRoutePersonId } from './authority-admission.js';

const DERIVED_MS = 24 * 3_600_000;

/** As the operator names a role: the server and the role in it. No id of a person looks like that. */
export const discordRoleId = (server: string, role: string): string => `role:${server}:${role}`;

interface RoleGrant {
  readonly grant: ManagedBotGrant;
  readonly server: string;
  readonly role: string;
}

/** The roles that may ask a bot behind this connection. */
export function roleGrantsOf(ref: ManagedBotMessengerRef, nowMs: number): RoleGrant[] {
  const prefix = managedBotRoutePersonId({ ...ref, id: 'role:' });
  return listLiveManagedBotGrants(nowMs).flatMap((grant) => {
    if (grant.principal.kind !== 'chat' || !grant.principal.id.startsWith(prefix)) return [];
    const [server = '', role = ''] = grant.principal.id.slice(prefix.length).split(':');
    return [{ grant, server, role }];
  });
}

/** People whose access came from a role, for the look at them between their messages. */
export function peopleWithRoleGrant(ref: ManagedBotMessengerRef, nowMs: number): ManagedBotMessengerPerson[] {
  const prefix = managedBotRoutePersonId({ ...ref, id: '' });
  const people = new Map<string, ManagedBotMessengerPerson>();
  for (const { principal, parentId } of listLiveManagedBotGrants(nowMs)) {
    if (parentId !== undefined && principal.kind === 'chat' && principal.id.startsWith(prefix)) people.set(principal.id, { id: principal.id.slice(prefix.length), label: principal.label });
  }
  return [...people.values()];
}

/**
 * Brings the access of one person in line with the roles they have. `rolesAt` has what Discord said just now, for every server that a
 * grant names; a server without an entry counts as left. Returns whether any of their roles may ask a bot.
 */
export function followRoles(ref: ManagedBotMessengerRef, person: ManagedBotMessengerPerson, rolesAt: ReadonlyMap<string, readonly string[]>, nowMs: number): boolean {
  const principal = { kind: 'chat' as const, id: managedBotRoutePersonId({ ...ref, id: person.id }), label: person.label };
  return managedBotAuthorityDatabase().transaction(() => {
    const held = roleGrantsOf(ref, nowMs).filter(({ server, role }) => rolesAt.get(server)?.includes(role) === true).map(({ grant }) => grant);
    for (const grant of listLiveManagedBotGrants(nowMs)) {
      if (grant.parentId === undefined || grant.principal.kind !== 'chat' || grant.principal.id !== principal.id) continue;
      if (held.some(({ id }) => id === grant.parentId)) extendManagedBotGrant(grant.id, nowMs + DERIVED_MS, nowMs);
      else revokeManagedBotGrant(grant.id, nowMs);
    }
    for (const { id, botId, rights, projects } of held) {
      if (liveManagedBotGrant(botId, principal, nowMs) === null) insertManagedBotGrant({ id: `mbg_${randomBytes(16).toString('hex')}`, botId, principal, rights, projects, parentId: id }, nowMs + DERIVED_MS, nowMs);
    }
    return held.length > 0;
  })();
}
