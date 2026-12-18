/**
 * PAN-5022 D-3, D-4, D-11: open, authenticate and apply a phone's prefs box relayed through the
 * overdeck.ai directory (`prefs-event`).
 *
 * The phone boxes `{ v, clientId, environmentId, revision, prefs }` with `crypto_box_easy` from its
 * link secret key for this machine to the machine public key. The machine tries each active phone
 * record whose `clientId` matches the frame's and opens the box with that record's `phoneKey`; the
 * first that opens is the sender. That proves the same link key the link channel's Noise handshake
 * proves, and no bearer token ever reaches the directory. A box authorizes only "set the sending
 * phone's own notification preferences on this machine", and only for a record holding `tell`.
 *
 * Every outcome but `failed` is final, so the caller acknowledges it and the directory drops the row
 * (`shouldAck`). `failed` is a local error (token reload, machine key, environment id, store write):
 * the directory keeps the row and sends it again on the next `hello`.
 */
import { parsePhonePrefsRelayPlaintext, type PhoneNotificationPreferences } from '@overdeck/contracts';
import { listActiveRecordsOfKind, refreshAccessTokens, scopeSatisfies, type PublicAccessTokenRecord } from '../access-tokens.js';
import type { MachineKeyPair } from '../anywhere/machine-key.js';
import { openBoxFrom } from '../anywhere/sealed-box.js';
import { setPhoneNotificationPreferences, type PhonePrefsSource } from './phone-preferences-store.js';

export type RelayRejection = 'bad_box' | 'unknown_sender' | 'bad_plaintext' | 'wrong_client' | 'wrong_machine' | 'no_scope';

export type RelayOutcome =
  | { kind: 'stored' }
  | { kind: 'stale' }
  | { kind: 'rejected'; reason: RelayRejection }
  | { kind: 'failed'; reason: string };

export interface RelayDeps {
  keyPair(): Promise<MachineKeyPair>;
  environmentId(): Promise<string>;
  /** Default `refreshAccessTokens`: a phone paired moments ago must be found. */
  refreshTokens(): Promise<void>;
  /** Default `() => listActiveRecordsOfKind('phone')`. */
  activePhones(): readonly PublicAccessTokenRecord[];
  /** Default `setPhoneNotificationPreferences`. */
  store(clientId: string, prefs: PhoneNotificationPreferences, source: PhonePrefsSource): Promise<'stored' | 'stale'>;
}

/** The production deps around the two the caller owns (the machine key and environment id). */
export function defaultRelayDeps(own: Pick<RelayDeps, 'keyPair' | 'environmentId'>): RelayDeps {
  return {
    ...own,
    refreshTokens: refreshAccessTokens,
    activePhones: () => listActiveRecordsOfKind('phone'),
    store: setPhoneNotificationPreferences,
  };
}

const HEX_KEY_RE = /^[0-9a-f]{64}$/;
const rejected = (reason: RelayRejection): RelayOutcome => ({ kind: 'rejected', reason });
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Applies one relayed box (D-3, D-4); never throws. */
export async function applyRelayedPrefs(frame: { clientId: string; box: string }, deps: RelayDeps): Promise<RelayOutcome> {
  let keyPair: MachineKeyPair;
  let environmentId: string;
  try {
    await deps.refreshTokens();
    keyPair = await deps.keyPair();
    environmentId = await deps.environmentId();
  } catch (error) {
    return { kind: 'failed', reason: messageOf(error) };
  }

  const boxed = Buffer.from(frame.box, 'base64');
  if (boxed.byteLength === 0 || boxed.toString('base64') !== frame.box) return rejected('bad_box');

  let sender: PublicAccessTokenRecord | null = null;
  let opened: Buffer | null = null;
  for (const record of deps.activePhones()) {
    if (record.clientId !== frame.clientId || !record.phoneKey || !HEX_KEY_RE.test(record.phoneKey)) continue;
    opened = openBoxFrom(boxed, Buffer.from(record.phoneKey, 'hex'), keyPair);
    if (opened) {
      sender = record;
      break;
    }
  }
  if (!sender || !opened) return rejected('unknown_sender');

  let value: unknown;
  try {
    value = JSON.parse(opened.toString('utf8'));
  } catch {
    return rejected('bad_plaintext');
  }
  const plaintext = parsePhonePrefsRelayPlaintext(value);
  if (!plaintext) return rejected('bad_plaintext');
  if (plaintext.clientId !== frame.clientId) return rejected('wrong_client');
  if (plaintext.environmentId !== environmentId) return rejected('wrong_machine');
  if (!scopeSatisfies(sender.scopes, 'tell')) return rejected('no_scope');

  try {
    const result = await deps.store(frame.clientId, plaintext.prefs, { tokenId: sender.id, revision: plaintext.revision });
    return { kind: result };
  } catch (error) {
    return { kind: 'failed', reason: messageOf(error) };
  }
}

/** D-11: acknowledge everything but a local failure, which the directory retries on the next hello. */
export function shouldAck(outcome: RelayOutcome): boolean {
  return outcome.kind !== 'failed';
}
