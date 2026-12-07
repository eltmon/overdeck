/**
 * The `BrowserPasswords` service the dashboard routes use (PAN-6046 PRD WI-12, WI-15, §5.7, D-8,
 * D-9, D-22). The one Effect module over the Promise modules (vaults, re-auth): each method calls
 * them with `Effect.tryPromise` and turns a store or re-auth failure into a `BrowserPasswordsError`
 * that already names its HTTP status, error code and copy, so the routes stay thin.
 *
 * Person-only access (D-8) is the routes' job; this service trusts the credential key it is given.
 * No answer carries a password or note except `reveal`, and no error carries a submitted value.
 */
import { hostname } from 'node:os';
import {
  browserPasswordReauthUnavailableCopy,
  browserPasswordsUnavailableCopy,
  INCOGNITO_BROWSER_PROFILE_ID,
  type BrowserPasswordEntrySummary,
  type BrowserPasswordsPlatform,
  type BrowserPasswordsStatus,
  type BrowserPasswordUnavailableReason,
} from '@overdeck/contracts';
import { Context, Effect, Layer, Schema } from 'effect';

import { profileExists } from '../profile-resolution.js';
import { defaultBrowserPasswordReauth, type Reauth, type ReauthPurpose } from './reauth.js';
import type { BrowserPasswordStoreFailure, BrowserPasswordStoreResult } from './vault-file.js';
import { siteToBrowserPasswordOrigin } from './vault-store.js';
import { defaultPasswordVaults, type BrowserPasswordVaults } from './vaults.js';

/** One failure, ready for its HTTP answer: `{ error: code, message, ...extra }` with `status`. */
export class BrowserPasswordsError extends Schema.TaggedErrorClass<BrowserPasswordsError>()('BrowserPasswordsError', {
  status: Schema.Int,
  code: Schema.String,
  detail: Schema.String,
  extra: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface BrowserPasswordEntryInput {
  readonly site: string;
  readonly username: string;
  readonly password: string;
  readonly note: string;
}

export interface BrowserPasswordEntryEditInput {
  readonly site?: string;
  readonly username?: string;
  readonly password?: string;
  readonly note?: string;
}

export interface BrowserPasswordsService {
  readonly status: Effect.Effect<BrowserPasswordsStatus>;
  readonly list: (
    profileId: string,
  ) => Effect.Effect<{ entries: BrowserPasswordEntrySummary[]; neverOrigins: string[] }, BrowserPasswordsError>;
  readonly add: (
    profileId: string,
    input: BrowserPasswordEntryInput,
  ) => Effect.Effect<BrowserPasswordEntrySummary, BrowserPasswordsError>;
  readonly edit: (
    profileId: string,
    entryId: string,
    input: BrowserPasswordEntryEditInput,
  ) => Effect.Effect<BrowserPasswordEntrySummary, BrowserPasswordsError>;
  readonly remove: (profileId: string, entryId: string) => Effect.Effect<void, BrowserPasswordsError>;
  readonly removeAll: (profileId: string) => Effect.Effect<{ deleted: number }, BrowserPasswordsError>;
  readonly forgetNever: (profileId: string, origin: string) => Effect.Effect<void, BrowserPasswordsError>;
  readonly reauth: (
    credentialKey: string,
    input: { readonly password: string; readonly purpose: ReauthPurpose; readonly tabId?: string },
  ) => Effect.Effect<{ ok: true; fillTicket?: string }, BrowserPasswordsError>;
  readonly reveal: (
    profileId: string,
    entryId: string,
    credentialKey: string,
  ) => Effect.Effect<{ password: string; note: string }, BrowserPasswordsError>;
}

export class BrowserPasswords extends Context.Service<BrowserPasswords, BrowserPasswordsService>()(
  'BrowserPasswords',
) {}

export interface BrowserPasswordsDeps {
  readonly vaults: BrowserPasswordVaults;
  readonly reauth: Reauth;
  readonly platform: NodeJS.Platform;
  readonly machine: string;
  readonly profileExists: (profileId: string) => Promise<boolean>;
}

const fail = (status: number, code: string, detail: string, extra?: Record<string, unknown>) =>
  new BrowserPasswordsError({ status, code, detail, ...(extra ? { extra } : {}) });

export const platformOf = (platform: NodeJS.Platform): BrowserPasswordsPlatform =>
  platform === 'darwin' || platform === 'linux' || platform === 'win32' ? platform : 'other';

/** The HTTP answer of a store failure (§5.7). */
export function storeFailureError(failure: BrowserPasswordStoreFailure, machine: string): BrowserPasswordsError {
  switch (failure.reason) {
    case 'unavailable':
      return unavailableError(failure.cause, machine);
    case 'not-found':
      return fail(404, 'not_found', 'That saved password no longer exists.');
    case 'invalid-origin':
      return fail(400, 'invalid_site', 'Enter a site such as example.com or https://example.com.');
    case 'invalid-password':
      return fail(400, 'invalid_password', 'Enter a password.');
    case 'duplicate':
      return fail(409, 'duplicate', 'A password for this site and username is already saved.');
    case 'write-failed':
      return fail(500, 'write_failed', 'Overdeck could not save the change on this machine.');
  }
}

const unavailableError = (reason: BrowserPasswordUnavailableReason, machine: string) => {
  const message = browserPasswordsUnavailableCopy(reason, { machine });
  return fail(409, 'passwords_unavailable', message, { reason });
};

export function make(deps: BrowserPasswordsDeps): BrowserPasswordsService {
  const { vaults, reauth, machine } = deps;

  /** The profile's vault once passwords are available; 400 for Incognito or an unknown profile. */
  const vaultOf = (profileId: string) =>
    Effect.gen(function* () {
      const exists =
        profileId !== INCOGNITO_BROWSER_PROFILE_ID &&
        (yield* Effect.promise(() => deps.profileExists(profileId).catch(() => false)));
      const vault = exists ? vaults.vaultFor(profileId) : null;
      if (!vault) return yield* fail(400, 'invalid_profile', 'Choose a browser profile other than Incognito.');
      const availability = yield* Effect.promise(() => vaults.seal.availability());
      if (!availability.available) return yield* unavailableError(availability.reason, machine);
      return vault;
    });

  /** Runs a store call; a failure becomes its HTTP error. */
  const store = <A>(run: () => Promise<BrowserPasswordStoreResult<A>>) =>
    Effect.tryPromise({
      try: run,
      catch: () => fail(500, 'write_failed', 'Overdeck could not read or save passwords.'),
    }).pipe(
      Effect.flatMap((result) =>
        result.ok ? Effect.succeed(result.value) : Effect.fail(storeFailureError(result, machine)),
      ),
    );

  const status: BrowserPasswordsService['status'] = Effect.promise(async () => ({
    availability: await vaults.seal.availability(),
    reauthMethod: await reauth.method(),
    platform: platformOf(deps.platform),
    machine,
  }));

  return {
    status,
    list: (profileId) => Effect.flatMap(vaultOf(profileId), (vault) => store(() => vault.list())),
    add: (profileId, input) =>
      Effect.gen(function* () {
        const vault = yield* vaultOf(profileId);
        const origin = siteToBrowserPasswordOrigin(input.site);
        if (!origin) return yield* storeFailureError({ ok: false, reason: 'invalid-origin' }, machine);
        const added = yield* store(() =>
          vault.add(
            { origin, username: input.username, password: input.password, note: input.note },
            { replaceExisting: false },
          ),
        );
        return added.entry;
      }),
    edit: (profileId, entryId, input) =>
      Effect.flatMap(vaultOf(profileId), (vault) => store(() => vault.edit(entryId, input))),
    remove: (profileId, entryId) =>
      Effect.flatMap(vaultOf(profileId), (vault) => store(() => vault.delete(entryId))).pipe(Effect.asVoid),
    removeAll: (profileId) =>
      Effect.flatMap(vaultOf(profileId), (vault) => store(() => vault.deleteAll())).pipe(
        Effect.map((deleted) => ({ deleted })),
      ),
    forgetNever: (profileId, origin) =>
      Effect.flatMap(vaultOf(profileId), (vault) => store(() => vault.removeNever(origin))).pipe(Effect.asVoid),
    reauth: (credentialKey, input) =>
      Effect.gen(function* () {
        const result = yield* Effect.promise(() => reauth.verify({ ...input, credentialKey }));
        if (result.ok) return { ok: true as const, ...(result.fillTicket ? { fillTicket: result.fillTicket } : {}) };
        switch (result.reason) {
          case 'wrong':
            return yield* fail(401, 'reauth_wrong', 'That password is not right.');
          case 'locked':
            return yield* fail(
              429,
              'reauth_locked',
              `Too many attempts. Try again in ${result.retryAfterSeconds ?? 60} seconds.`,
              {
                retryAfterSeconds: result.retryAfterSeconds ?? 60,
              },
            );
          case 'unavailable':
            return yield* fail(409, 'reauth_unavailable', browserPasswordReauthUnavailableCopy({ machine }));
          case 'failed':
            return yield* fail(503, 'reauth_failed', 'Overdeck could not check the password on this machine.');
        }
      }),
    reveal: (profileId, entryId, credentialKey) =>
      Effect.gen(function* () {
        const vault = yield* vaultOf(profileId);
        const method = yield* Effect.promise(() => reauth.method());
        if (method === 'unavailable') {
          return yield* fail(409, 'reauth_unavailable', browserPasswordReauthUnavailableCopy({ machine }));
        }
        if (!reauth.hasGrace(credentialKey)) {
          return yield* fail(403, 'reauth_required', 'Enter your system password to show or copy saved passwords.', {
            method,
          });
        }
        const password = yield* store(() => vault.getPassword(entryId));
        const note = yield* store(() => vault.getNote(entryId));
        return { password, note };
      }),
  };
}

export const layer = Layer.sync(BrowserPasswords, () =>
  make({
    vaults: defaultPasswordVaults(),
    reauth: defaultBrowserPasswordReauth(),
    platform: process.platform,
    machine: hostname(),
    profileExists: (profileId) => profileExists(profileId),
  }),
);
