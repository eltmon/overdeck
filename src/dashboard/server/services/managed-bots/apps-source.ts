/**
 * PAN-8197: what stands behind the connected tools of a managed bot. `memory-abilities.ts` allows, checks and calls an operation the
 * same way, whether it belongs to an MCP server of the project, to one of this computer, to Composio or to Google.
 */
import { createHash } from 'node:crypto';

import type { ManagedBotOperationOffer } from '@overdeck/contracts';

import type { NamedServer } from '../../../../lib/fleet/owner-restrict.js';
import type { RemoteToolList, RemoteToolResult } from '../../../../lib/mcp/remote-tools.js';
import type { ManagedBotJobRecord } from '../../../../lib/overdeck/managed-bot-authority-records.js';

/** What the operator decides about: the arguments as they are shown and run, and the state of the target they were written for; null when there is none yet. */
export interface PreparedToolCall {
  readonly args: Record<string, unknown>;
  readonly revision: string | null;
}

export interface ManagedBotToolSource {
  readonly projectKey: string;
  /** What people and the bot call it. */
  readonly vendor: string;
  /** Who gets what the bot sends. */
  readonly host: string;
  /** The connection of the bot it belongs to; null for a server of the project. */
  readonly appId: string | null;
  /** Names the account with its sign-in and its reach. With another one, what was allowed does not count. Hashed before it is kept. */
  readonly accountKey: string;
  /** Why nothing of it can be used now, for people; null when it can. */
  readonly blocked: string | null;
  /** As whom it writes, for the owner of a vendor (PAN-8213). Null when the service itself lets this sign-in only read. */
  readonly writesAs: NamedServer | null;
  list(): Promise<RemoteToolList>;
  /** `effectId` names this one call, so that a service that can tell does nothing twice. */
  call(operation: string, definition: string, args: Readonly<Record<string, unknown>>, effectId: string): Promise<RemoteToolResult>;
  /** Looks the target up before the operator is asked. Null: the arguments say everything. */
  prepare?(operation: string, args: Readonly<Record<string, unknown>>, job: ManagedBotJobRecord): Promise<PreparedToolCall | { readonly code: string } | null>;
  /** The state of the target now, in the words of `prepare`. */
  revision?(operation: string, args: Readonly<Record<string, unknown>>): Promise<string | null>;
}

/** An operation that Overdeck itself describes. `description` and the rest are what the operator allows, as with any other. */
export function ownOffer(offer: Omit<ManagedBotOperationOffer, 'definition'>): ManagedBotOperationOffer {
  const { name, description, inputSchema, readOnly, staysPrivate = false } = offer;
  return { ...offer, definition: createHash('sha256').update(JSON.stringify([name, description, inputSchema, readOnly, staysPrivate])).digest('hex') };
}
