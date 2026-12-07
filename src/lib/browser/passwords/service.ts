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
  browserCookieImportFailureCopy,
  browserPasswordReauthUnavailableCopy,
  browserPasswordsUnavailableCopy,
  INCOGNITO_BROWSER_PROFILE_ID,
  type BrowserPasswordEntrySummary,
  type BrowserPasswordImportSummary,
  type BrowserPasswordsPlatform,
  type BrowserPasswordsStatus,
  type BrowserPasswordUnavailableReason,
} from '@overdeck/contracts';
import { Context, Effect, Layer, Schema } from 'effect';

import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';

import { BROWSER_COOKIE_IMPORT_SOURCES, findCookieImportSource, sourcePathContext } from '../cookie-import/sources.js';
import { profileExists } from '../profile-resolution.js';
import {
  ChromiumPasswordImportError,
  listChromiumPasswordSources,
  readChromiumPasswords,
  type ChromiumPasswordImportFailure,
  type ChromiumPasswordImportResult,
} from './chromium-import.js';
import { parseBrowserPasswordCsv, type BrowserPasswordCsvParseError } from './csv-import.js';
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
  /** WI-15: Chromium-family browsers on this machine with a profile that has saved logins. */
  readonly importSources: Effect.Effect<
    { machine: string; sources: BrowserPasswordImportSource[] },
    BrowserPasswordsError
  >;
  readonly importBrowser: (
    profileId: string,
    input: { readonly sourceId: string; readonly profileDirectory: string },
  ) => Effect.Effect<{ ok: true; summary: BrowserPasswordImportSummary }, BrowserPasswordsError>;
  readonly importCsv: (
    profileId: string,
    input: { readonly fileName: string; readonly text: string },
  ) => Effect.Effect<{ ok: true; summary: BrowserPasswordImportSummary }, BrowserPasswordsError>;
}

export interface BrowserPasswordImportSource {
  readonly sourceId: string;
  readonly name: string;
  readonly profiles: ReadonlyArray<{ readonly directory: string; readonly name: string }>;
}

/** The import readers (WI-13): injected by tests, the real Chromium reader otherwise. */
export interface BrowserPasswordImportReaders {
  readonly listSources: () => Promise<BrowserPasswordImportSource[]>;
  /** Rejects with `ChromiumPasswordImportError` (its `reason` picks the copy). */
  readonly readBrowser: (input: {
    readonly sourceId: string;
    readonly profileDirectory: string;
  }) => Promise<ChromiumPasswordImportResult>;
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
  readonly importReaders?: BrowserPasswordImportReaders;
}

const withNode = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServicesLayer)) as Effect.Effect<A, E, never>);

/** The real readers: P9's Chromium-family sources and paths on this machine. */
export const defaultImportReaders = (): BrowserPasswordImportReaders => ({
  listSources: () =>
    withNode(
      Effect.flatMap(sourcePathContext, (context) =>
        listChromiumPasswordSources(BROWSER_COOKIE_IMPORT_SOURCES, context),
      ),
    ),
  readBrowser: ({ sourceId, profileDirectory }) => {
    const definition = findCookieImportSource(sourceId);
    if (!definition) return Promise.reject(new ChromiumPasswordImportError({ reason: 'unknownSource' }));
    return withNode(
      Effect.flatMap(sourcePathContext, (context) => readChromiumPasswords({ definition, context, profileDirectory })),
    );
  },
});

/** §5.11: the copy of an import failure. */
export function passwordImportFailureMessage(
  reason: ChromiumPasswordImportFailure,
  vars: {
    readonly browser: string;
    readonly profile: string;
    readonly machine: string;
    readonly platform: NodeJS.Platform;
  },
): string {
  switch (reason) {
    case 'browserRunning':
      return `Close ${vars.browser} and try again.`;
    case 'noLogins':
      return `No saved passwords were found in ${vars.browser} (${vars.profile}).`;
    case 'unknownSource':
    case 'unknownProfile':
      return `${vars.browser} (${vars.profile}) was not found on ${vars.machine}.`;
    default:
      return browserCookieImportFailureCopy(reason, vars).body;
  }
}

const CSV_ERRORS: Record<BrowserPasswordCsvParseError, { code: string; message: string }> = {
  'too-large': { code: 'too_large', message: 'The file is larger than 1 MB.' },
  'too-many-rows': { code: 'too_many_rows', message: 'The file has more than 3000 rows.' },
  'missing-columns': { code: 'missing_columns', message: 'The file has no URL and password columns.' },
  'malformed-csv': { code: 'malformed_csv', message: 'The file is not valid CSV.' },
};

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
  const readers = deps.importReaders ?? defaultImportReaders();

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
    importSources: Effect.tryPromise({
      try: () => readers.listSources(),
      catch: () => fail(500, 'import_failed', 'Overdeck could not list the browsers on this machine.'),
    }).pipe(Effect.map((sources) => ({ machine, sources }))),
    importBrowser: (profileId, input) =>
      Effect.gen(function* () {
        const vault = yield* vaultOf(profileId);
        const sources = yield* Effect.promise(() =>
          readers.listSources().catch(() => [] as BrowserPasswordImportSource[]),
        );
        const source = sources.find((candidate) => candidate.sourceId === input.sourceId);
        const vars = {
          browser: source?.name ?? findCookieImportSource(input.sourceId)?.name ?? input.sourceId,
          profile:
            source?.profiles.find((profile) => profile.directory === input.profileDirectory)?.name ??
            input.profileDirectory,
          machine,
          platform: deps.platform,
        };
        const read = yield* Effect.tryPromise({
          try: () => readers.readBrowser(input),
          catch: (error) => {
            const reason = error instanceof ChromiumPasswordImportError ? error.reason : 'readFailed';
            return fail(409, 'import_failed', passwordImportFailureMessage(reason, vars), { reason });
          },
        });
        const summary = yield* store(() => vault.importRows(read.rows));
        return {
          ok: true as const,
          summary: { ...summary, undecryptable: summary.undecryptable + read.undecryptable },
        };
      }),
    importCsv: (profileId, input) =>
      Effect.gen(function* () {
        const vault = yield* vaultOf(profileId);
        const parsed = parseBrowserPasswordCsv(input.text);
        if (parsed.error) {
          const { code, message } = CSV_ERRORS[parsed.error];
          return yield* fail(400, code, message);
        }
        const rows = parsed.rows.map((row) => ({
          origin: row.url,
          username: row.username,
          password: row.password,
          note: row.note,
        }));
        const summary = yield* store(() => vault.importRows(rows));
        return { ok: true as const, summary: { ...summary, invalid: summary.invalid + parsed.invalid } };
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
