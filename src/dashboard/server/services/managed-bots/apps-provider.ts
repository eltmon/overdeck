/**
 * PAN-8197: what `apps-grants.ts` needs from each kind of app: a sign-in, a source of tools, and a way to let go. Google
 * (`apps-google.ts`), Composio and the MCP servers of this computer (`apps-providers.ts`) stand behind it.
 */
import type { ManagedBotAppKind, ManagedBotAppLimits } from '@overdeck/contracts';

import type { ManagedBotAppPatch, ManagedBotAppRecord } from '../../../../lib/overdeck/managed-bot-app-records.js';
import type { ManagedBotAnswer } from './identity-directory.js';
import type { ManagedBotToolSource } from './apps-source.js';

/** What a finished sign-in or a change of the limits writes into the connection. */
export type AppPatch = Pick<ManagedBotAppPatch, 'account' | 'limits' | 'widened' | 'cursor' | 'note'>;
export type Refused = { readonly refused: ManagedBotAnswer };

export interface ManagedBotAppProvider {
  readonly kind: ManagedBotAppKind;
  /** Whether there is something of this name to connect, and the limits it begins with. */
  offers(access: string): Promise<Refused | { readonly limits: ManagedBotAppLimits }>;
  title(access: string): string;
  host(app: ManagedBotAppRecord): string;
  scopes(access: string): readonly string[];
  /** Begins the sign-in: a page to open, or nothing to do for the person. */
  signIn(app: ManagedBotAppRecord): Promise<Refused | { readonly url: string } | { readonly done: AppPatch }>;
  /** Null while the person is not done. `address`: where the browser ended. */
  finish(app: ManagedBotAppRecord, address: string | null): Promise<Refused | { readonly done: AppPatch } | null>;
  /** Checks new limits, and says whether they reach more than before. */
  limits(app: ManagedBotAppRecord, limits: unknown): Promise<Refused | { readonly patch: AppPatch; readonly said?: string }>;
  /** Null for a connection that nobody has signed in to. */
  source(app: ManagedBotAppRecord): Promise<ManagedBotToolSource | null>;
  /** One read, and one sentence about it without anything that was read. */
  test(app: ManagedBotAppRecord): Promise<Refused | { readonly said: string }>;
  /** Forgets the sign-in here, and there as far as that is possible. Says what is left to the person. Done again without harm. */
  forget(app: ManagedBotAppRecord): Promise<string | null>;
}
