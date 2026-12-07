/**
 * Cookie import (PAN-6045 PRD §5.10, D-8, D-11; Orca ORCA-5..10, t3code T3-43): the
 * `BrowserCookieImport` Effect service behind the cookie-import routes and the CLI.
 *
 * - `listSources`: the browsers installed on this machine with their profiles and cookie counts,
 *   the policy switch, the machine name and the last import.
 * - `check`: reads and decrypts one source profile (or parses an uploaded JSON file) into a
 *   private copy, plans the import, and keeps the cookies in server memory under a random
 *   `checkId` for 10 minutes (at most 4 at once). It answers counts and domain names only.
 * - `run`: validates the target, answers at once, and writes in the background (not tied to the
 *   request) under the profile's cookie mutation lock; `status` reports progress. A finished run
 *   keeps its status for 10 minutes and drops its cookies at once.
 *
 * No cookie value, key or secret leaves this module: errors carry a reason and the approved copy
 * (`browserCookieImportFailureCopy`), responses carry counts and labels.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { hostname as osHostname } from 'node:os';
import { promisify } from 'node:util';
import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import {
  BROWSER_COOKIE_IMPORT_PREVIEW_DOMAINS,
  INCOGNITO_BROWSER_PROFILE_ID,
  browserCookieImportFailureCopy,
  type BrowserCookieImportCheck,
  type BrowserCookieImportCheckInput,
  type BrowserCookieImportCopyVars,
  type BrowserCookieImportFailureReason,
  type BrowserCookieImportPolicy,
  type BrowserCookieImportRecord,
  type BrowserCookieImportRunStatus,
  type BrowserCookieImportSource,
  type BrowserCookieImportSourceList,
  type BrowserCookieImportTarget,
} from '@overdeck/contracts';
import { Context, Effect, Layer, Schema } from 'effect';

import { BrowserProfileLimitError, BrowserProfileNameError, BrowserProfiles } from '../profiles.js';
import { ServerBrowser } from '../server-browser.js';
import { readChromiumCookies } from './chromium-cookies.js';
import type { CookieReadResult } from './cookie-database.js';
import { readFirefoxCookies } from './firefox-cookies.js';
import * as History from './import-history.js';
import { planImport, type ImportPlan } from './import-plan.js';
import { writeImport, type ImportWriteContext } from './import-write.js';
import { parseCookieFile } from './json-cookies.js';
import { withCookieMutationLock } from './mutation-lock.js';
import { readCookieImportPolicy } from './policy.js';
import { readSafariCookies, safariAccessDenied } from './safari-cookies.js';
import {
  appBoundKeyPresent,
  countProfileCookies,
  isSourceInstalled,
  isSourceRunning,
  type SourceStateDeps,
} from './source-state.js';
import {
  BROWSER_COOKIE_IMPORT_SOURCES,
  UnknownSourceProfileError,
  findCookieImportSource,
  listSourceProfiles,
  resolveCookieDatabase,
  sourcePathContext,
  type BrowserCookieImportPathContext,
  type BrowserCookieImportSourceDefinition,
} from './sources.js';

export const COOKIE_IMPORT_CHECK_TTL_MS = 10 * 60_000;
export const COOKIE_IMPORT_MAX_CHECKS = 4;

/** Why a check, run or status failed, with the approved copy. Never carries a cookie value. */
export class BrowserCookieImportError extends Schema.TaggedErrorClass<BrowserCookieImportError>()('BrowserCookieImportError', {
  reason: Schema.String,
  title: Schema.NullOr(Schema.String),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const failure = (reason: BrowserCookieImportFailureReason, vars: BrowserCookieImportCopyVars = {}, detail?: string) => {
  const copy = browserCookieImportFailureCopy(reason, vars);
  return new BrowserCookieImportError({ reason, title: copy.title, detail: detail ?? copy.body });
};

export interface CookieImportHistory {
  readonly recordImport: (entry: History.CookieImportEntry) => Promise<void>;
  readonly lastImport: () => Promise<BrowserCookieImportRecord | null>;
  readonly importedProfileIds: () => Promise<ReadonlyArray<string>>;
}

/** What a source profile read needs; the default reads the real browser files. */
export type ReadSourceCookies = (input: {
  readonly definition: BrowserCookieImportSourceDefinition;
  readonly context: BrowserCookieImportPathContext;
  readonly database: string;
}) => Promise<CookieReadResult>;

export interface BrowserCookieImportDeps {
  readonly browser: Pick<ServerBrowser['Service'], 'liveContext' | 'partitionContext' | 'restartPartition' | 'tabsForProfile'>;
  readonly profiles: Pick<BrowserProfiles['Service'], 'create' | 'list'>;
  readonly readPolicy: () => Promise<BrowserCookieImportPolicy>;
  readonly pathContext: () => Promise<BrowserCookieImportPathContext>;
  readonly sources: ReadonlyArray<BrowserCookieImportSourceDefinition>;
  readonly sourceState: SourceStateDeps;
  readonly readSourceCookies: ReadSourceCookies;
  readonly history: CookieImportHistory;
  /** PAN-6045 WI-15: snapshot the profile's session cookies after a write. */
  readonly saveSessionCookies: (profileId: string) => Promise<void>;
  readonly openFullDiskAccess: () => Promise<void>;
  readonly hostname: () => string;
  readonly now: () => number;
  readonly newCheckId: () => string;
  readonly warn: (message: string, error?: unknown) => void;
}

const runNode = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect);
const withNode = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServicesLayer)) as Effect.Effect<A, E, never>);

/** A read error from any reader; each carries a `reason` that is a failure reason. */
const readerReason = (error: unknown): BrowserCookieImportFailureReason => {
  const reason = typeof error === 'object' && error !== null && 'reason' in error ? error.reason : undefined;
  return typeof reason === 'string' ? (reason as BrowserCookieImportFailureReason) : 'readFailed';
};

const defaultReadSourceCookies: ReadSourceCookies = async ({ definition, context, database }) => {
  if (definition.engine === 'chromium') {
    const root = definition.userDataDirectory(context);
    return withNode(
      readChromiumCookies({
        cookieDatabasePath: database,
        keychainService: definition.keychainService,
        keychainAccount: definition.keychainAccount,
        linuxSecretApplication: definition.linuxSecretApplication,
        localStatePath: root === undefined ? undefined : context.path.join(root, 'Local State'),
        platform: context.platform,
      }),
    );
  }
  if (definition.engine === 'firefox') return runNode(readFirefoxCookies(database, context.platform));
  return runNode(readSafariCookies(database));
};

const execFileAsync = promisify(execFile);

export function defaultBrowserCookieImportDeps(
  browser: BrowserCookieImportDeps['browser'],
  profiles: BrowserCookieImportDeps['profiles'],
  overrides: Partial<BrowserCookieImportDeps> = {},
): BrowserCookieImportDeps {
  return {
    browser,
    profiles,
    readPolicy: () => readCookieImportPolicy(),
    pathContext: () => withNode(sourcePathContext),
    sources: BROWSER_COOKIE_IMPORT_SOURCES,
    sourceState: {},
    readSourceCookies: defaultReadSourceCookies,
    history: History,
    saveSessionCookies: async () => undefined,
    openFullDiskAccess: async () => {
      await execFileAsync('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles']);
    },
    hostname: osHostname,
    now: Date.now,
    newCheckId: randomUUID,
    warn: (message, error) => console.warn(message, error instanceof Error ? error.message : (error ?? '')),
    ...overrides,
  };
}

export class BrowserCookieImport extends Context.Service<
  BrowserCookieImport,
  {
    readonly listSources: Effect.Effect<BrowserCookieImportSourceList, BrowserCookieImportError>;
    readonly check: (input: BrowserCookieImportCheckInput) => Effect.Effect<BrowserCookieImportCheck, BrowserCookieImportError>;
    /** Validates the target and starts the write in the background; answers the first status. */
    readonly run: (
      checkId: string,
      target: BrowserCookieImportTarget,
    ) => Effect.Effect<BrowserCookieImportRunStatus, BrowserCookieImportError>;
    readonly status: (checkId: string) => Effect.Effect<BrowserCookieImportRunStatus, BrowserCookieImportError>;
    /** macOS only: opens System Settings at Full Disk Access. */
    readonly openFullDiskAccessSettings: Effect.Effect<void, BrowserCookieImportError>;
  }
>()('overdeck/browser/BrowserCookieImport') {}

interface CheckSession {
  readonly checkId: string;
  /** Dropped when the run finishes. */
  plan: ImportPlan | null;
  readonly sourceLabel: string;
  readonly sourceName: string;
  readonly sourceProfileName: string;
  expiresAt: number;
  status: BrowserCookieImportRunStatus | null;
}

const statusOf = (session: CheckSession): BrowserCookieImportRunStatus =>
  session.status ?? {
    checkId: session.checkId,
    state: 'running',
    total: session.plan?.writes.length ?? 0,
    written: 0,
    currentDomain: null,
    result: null,
    failure: null,
  };

export const make = (deps: BrowserCookieImportDeps): BrowserCookieImport['Service'] => {
  const sessions = new Map<string, CheckSession>();

  const prune = () => {
    const now = deps.now();
    for (const [checkId, session] of sessions) {
      if (session.status?.state !== 'running' && session.expiresAt <= now) sessions.delete(checkId);
    }
  };

  const remember = (session: CheckSession) => {
    prune();
    while (sessions.size >= COOKIE_IMPORT_MAX_CHECKS) {
      const oldest = [...sessions.values()].find((candidate) => candidate.status?.state !== 'running');
      if (oldest === undefined) break;
      sessions.delete(oldest.checkId);
    }
    sessions.set(session.checkId, session);
  };

  const sessionFor = (checkId: string): CheckSession => {
    prune();
    const session = sessions.get(checkId);
    if (session === undefined) throw failure('checkExpired');
    return session;
  };

  const requireAllowed = async () => {
    const policy = await deps.readPolicy();
    if (!policy.allowed) throw failure('policyDenied', {}, policy.message ?? undefined);
  };

  const sourceRow = async (
    definition: BrowserCookieImportSourceDefinition,
    context: BrowserCookieImportPathContext,
  ): Promise<BrowserCookieImportSource | null> => {
    if (!definition.platforms.includes(context.platform)) return null;
    if (!(await withNode(isSourceInstalled(definition, context)))) return null;
    const root = definition.userDataDirectory(context);
    const blocked =
      definition.engine === 'chromium' && context.platform === 'win32' && root !== undefined
        ? (await withNode(appBoundKeyPresent(context.path.join(root, 'Local State'))))
          ? ('appBoundEncryption' as const)
          : null
        : null;
    const profiles = await withNode(listSourceProfiles(definition, context));
    const counted = await Promise.all(
      profiles.map(async (profile) => ({
        directory: profile.directory,
        name: profile.name,
        cookieCount: blocked === null ? await countCookies(definition, context, profile.directory) : null,
      })),
    );
    return { id: definition.id, name: definition.name, engine: definition.engine, profiles: counted, blocked };
  };

  const countCookies = async (
    definition: BrowserCookieImportSourceDefinition,
    context: BrowserCookieImportPathContext,
    directory: string,
  ): Promise<number | null> => {
    if (definition.engine !== 'safari') return withNode(countProfileCookies(definition, context, directory));
    const database = await withNode(resolveCookieDatabase(definition, context, directory)).catch(() => undefined);
    if (database === undefined) return null;
    return deps
      .readSourceCookies({ definition, context, database })
      .then((read) => read.cookies.length + read.undecryptable)
      .catch(() => null);
  };

  const listSources = Effect.tryPromise({
    try: async (): Promise<BrowserCookieImportSourceList> => {
      const [policy, context, lastImport, importedProfileIds] = await Promise.all([
        deps.readPolicy(),
        deps.pathContext(),
        deps.history.lastImport(),
        deps.history.importedProfileIds(),
      ]);
      const rows = await Promise.all(deps.sources.map((definition) => sourceRow(definition, context)));
      return {
        machine: deps.hostname(),
        platform: context.platform,
        sources: rows.filter((row): row is BrowserCookieImportSource => row !== null),
        policy,
        lastImport,
        importedProfileIds: [...importedProfileIds],
      };
    },
    catch: (cause) => (cause instanceof BrowserCookieImportError ? cause : failure('readFailed', {}, 'The browser list could not be read.')),
  });

  /** Reads one source profile; every refusal is a failure reason with its copy. */
  const readBrowserSource = async (sourceId: string, profileDirectory: string) => {
    const definition = deps.sources.find((source) => source.id === sourceId) ?? findCookieImportSource(sourceId);
    if (definition === undefined) throw failure('unknownSource');
    const context = await deps.pathContext();
    const base = { browser: definition.name, platform: context.platform, machine: deps.hostname() };
    if (!definition.platforms.includes(context.platform)) throw failure('unsupportedPlatform', base);
    if (!(await withNode(isSourceInstalled(definition, context)))) throw failure('notInstalled', base);
    const profiles = await withNode(listSourceProfiles(definition, context));
    const profile = profiles.find((candidate) => candidate.directory === profileDirectory);
    const database = await withNode(resolveCookieDatabase(definition, context, profileDirectory)).catch((error: unknown) => {
      if (error instanceof UnknownSourceProfileError) throw failure('unknownSourceProfile', base);
      throw failure('readFailed', base);
    });
    if (profile === undefined) throw failure('unknownSourceProfile', base);
    const vars = { ...base, profile: profile.name, keychainService: definition.keychainService };
    if (database === undefined) throw failure('noCookies', vars);
    const root = definition.userDataDirectory(context);
    if (definition.engine === 'chromium' && context.platform === 'win32' && root !== undefined) {
      if (await withNode(appBoundKeyPresent(context.path.join(root, 'Local State')))) throw failure('appBoundEncryption', vars);
    }
    if (await withNode(isSourceRunning(definition, context, deps.sourceState))) throw failure('browserRunning', vars);
    if (definition.engine === 'safari' && (await runNode(safariAccessDenied(database)))) throw failure('needsFullDiskAccess', vars);
    const read = await deps.readSourceCookies({ definition, context, database }).catch((error: unknown) => {
      throw failure(readerReason(error), vars);
    });
    return { read, vars, sourceLabel: `${definition.name} · ${profile.name}`, sourceName: definition.name, sourceProfileName: profile.name };
  };

  const readFile = (fileName: string, text: string) => {
    const parsed = parseCookieFile(text);
    if (!parsed.ok) throw failure(parsed.reason, parsed.count === undefined ? {} : { count: parsed.count });
    const read: CookieReadResult = { cookies: parsed.cookies, undecryptable: parsed.invalid, undecryptableHosts: parsed.invalidHosts };
    return { read, vars: { browser: fileName }, sourceLabel: fileName, sourceName: 'JSON file', sourceProfileName: fileName };
  };

  const check: BrowserCookieImport['Service']['check'] = (input) =>
    Effect.tryPromise({
      try: async (): Promise<BrowserCookieImportCheck> => {
        await requireAllowed();
        const source = input.kind === 'browser' ? await readBrowserSource(input.sourceId, input.profileDirectory) : readFile(input.fileName, input.text);
        const plan = planImport(source.read, deps.now() / 1000);
        if (plan.writes.length === 0 && plan.skippedGoogle === 0 && plan.skippedInvalid === 0) throw failure('noCookies', source.vars);
        const checkId = deps.newCheckId();
        remember({
          checkId,
          plan,
          sourceLabel: source.sourceLabel,
          sourceName: source.sourceName,
          sourceProfileName: source.sourceProfileName,
          expiresAt: deps.now() + COOKIE_IMPORT_CHECK_TTL_MS,
          status: null,
        });
        return {
          checkId,
          sourceLabel: source.sourceLabel,
          sourceName: source.sourceName,
          total: source.read.cookies.length + source.read.undecryptable,
          importable: plan.writes.length,
          skippedGoogle: plan.skippedGoogle,
          skippedInvalid: plan.skippedInvalid,
          domains: plan.domains.slice(0, BROWSER_COOKIE_IMPORT_PREVIEW_DOMAINS),
          moreDomains: Math.max(0, plan.domains.length - BROWSER_COOKIE_IMPORT_PREVIEW_DOMAINS),
        };
      },
      catch: (cause) => (cause instanceof BrowserCookieImportError ? cause : failure('readFailed')),
    });

  /** The target profile: an existing one (never incognito) or a new imported profile. */
  const resolveTarget = async (session: CheckSession, target: BrowserCookieImportTarget) => {
    if (target.kind === 'existing') {
      if (target.profileId === INCOGNITO_BROWSER_PROFILE_ID) throw failure('invalidTarget');
      const listed = await Effect.runPromise(deps.profiles.list);
      const profile = listed.profiles.find((candidate) => candidate.id === target.profileId);
      if (profile === undefined) throw failure('invalidTarget', {}, 'That profile no longer exists. Choose another profile.');
      return { profileId: profile.id, profileName: profile.name };
    }
    const created = await Effect.runPromise(
      deps.profiles.create({
        name: target.name,
        source: {
          browserFamily: session.sourceName,
          profileName: session.sourceProfileName,
          importedAt: new Date(deps.now()).toISOString(),
        },
      }),
    ).catch((error: unknown) => {
      if (error instanceof BrowserProfileNameError) throw failure('invalidProfileName', { detail: error.detail });
      if (error instanceof BrowserProfileLimitError) throw failure('profileLimitReached');
      throw failure('sessionUnavailable', { detail: error instanceof Error ? error.message : String(error) });
    });
    return { profileId: created.id, profileName: created.name };
  };

  /** The background write. Never rejects: a failure becomes the session's failed status. */
  const write = async (session: CheckSession, plan: ImportPlan, target: { profileId: string; profileName: string }) => {
    const { profileId } = target;
    const update = (patch: Partial<BrowserCookieImportRunStatus>) => {
      session.status = { ...statusOf(session), ...patch };
    };
    try {
      const wasLive = (await Effect.runPromise(deps.browser.liveContext(profileId))) !== null;
      const context: ImportWriteContext = await Effect.runPromise(deps.browser.partitionContext(profileId)).catch((error: unknown) => {
        throw failure('sessionUnavailable', { detail: error instanceof Error ? error.message : String(error) });
      });
      const written = await withCookieMutationLock(profileId, () =>
        writeImport({ context, plan, onProgress: (count, currentDomain) => update({ written: count, currentDomain }) }),
      );
      await deps.saveSessionCookies(profileId).catch((error: unknown) => deps.warn('[browser] session cookie save failed:', error));
      // A cold partition is closed again so Chromium flushes the imported cookies to disk (H-5).
      if (!wasLive && (await Effect.runPromise(deps.browser.tabsForProfile(profileId))).length === 0) {
        await Effect.runPromise(deps.browser.restartPartition(profileId));
      }
      const skippedInvalid = plan.skippedInvalid + (plan.writes.length - written.imported);
      const result = {
        profileId,
        profileName: target.profileName,
        imported: written.imported,
        skipped: plan.skippedGoogle + skippedInvalid,
        skippedGoogle: plan.skippedGoogle,
        skippedInvalid,
        skippedDomains: [...plan.skippedDomains],
      };
      await deps.history
        .recordImport({ profileId, profileName: target.profileName, sourceLabel: session.sourceLabel, imported: result.imported, skipped: result.skipped })
        .catch((error: unknown) => deps.warn('[browser] cookie import history write failed:', error));
      update({ state: 'done', written: plan.writes.length, currentDomain: null, result });
    } catch (error) {
      const known = error instanceof BrowserCookieImportError ? error : failure('sessionUnavailable', { detail: 'the write failed' });
      update({ state: 'failed', currentDomain: null, failure: { reason: known.reason as BrowserCookieImportFailureReason, message: known.detail } });
    } finally {
      session.plan = null;
      session.expiresAt = deps.now() + COOKIE_IMPORT_CHECK_TTL_MS;
    }
  };

  const run: BrowserCookieImport['Service']['run'] = (checkId, target) =>
    Effect.tryPromise({
      try: async (): Promise<BrowserCookieImportRunStatus> => {
        await requireAllowed();
        const session = sessionFor(checkId);
        if (session.status?.state === 'running') throw failure('importBusy');
        const plan = session.plan;
        if (plan === null) throw failure('checkExpired');
        session.status = { ...statusOf(session), state: 'running' };
        try {
          const resolved = await resolveTarget(session, target);
          session.status = { ...statusOf(session), total: plan.writes.length };
          // Not tied to the request: closing the wizard does not stop the write (H-6).
          void write(session, plan, resolved);
          return statusOf(session);
        } catch (error) {
          session.status = null;
          throw error;
        }
      },
      catch: (cause) => (cause instanceof BrowserCookieImportError ? cause : failure('sessionUnavailable', { detail: 'the import could not start' })),
    });

  const status: BrowserCookieImport['Service']['status'] = (checkId) =>
    Effect.try({
      try: () => statusOf(sessionFor(checkId)),
      catch: (cause) => (cause instanceof BrowserCookieImportError ? cause : failure('checkExpired')),
    });

  const openFullDiskAccessSettings = Effect.tryPromise({
    try: async () => {
      const context = await deps.pathContext();
      if (context.platform !== 'darwin') throw failure('unsupportedPlatform', { browser: 'Safari' });
      await deps.openFullDiskAccess();
    },
    catch: (cause) => (cause instanceof BrowserCookieImportError ? cause : failure('readFailed', { browser: 'Safari' })),
  });

  return BrowserCookieImport.of({ listSources, check, run, status, openFullDiskAccessSettings });
};

/** Depends on `ServerBrowser` and `BrowserProfiles`. */
export const layer = Layer.effect(
  BrowserCookieImport,
  Effect.gen(function* () {
    const browser = yield* ServerBrowser;
    const profiles = yield* BrowserProfiles;
    return make(defaultBrowserCookieImportDeps(browser, profiles));
  }),
);
