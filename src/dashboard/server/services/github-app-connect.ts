/**
 * Creates the user's GitHub App through GitHub's manifest flow (PAN-6896 WI-9, D-3 to D-9).
 *
 * `begin()` opens a webhook relay channel and keeps one pending slot on this server. The browser
 * loads `startPage()`, which posts the manifest to GitHub; GitHub returns to the callback with a
 * one-time code, and `complete()` trades it for the App's credentials and writes them. Then
 * Overdeck looks for the installation by itself until the user has made it.
 *
 * One slot, like account sign-in: a callback with a wrong state leaves it, and the right state
 * uses it up before any network call. It lives 60 minutes, GitHub's own limit (D-5). The code, the
 * key and the webhook secret never appear in a result, a view or a log line (NFR-1).
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { GitHubAppConnectView } from '@overdeck/contracts';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { APP_DIR } from '../../../lib/github-app-auth.js';
import { findHomeInstallationId } from '../../../lib/github-app-check.js';
import {
  commitNewApp,
  GitHubAppAlreadyConfiguredError,
  GitHubAppDirNotEmptyError,
  readMissingAppFile,
  readSetupState,
  readUnexpectedEntries,
  writeInstallationId,
  type NewGitHubApp,
} from '../../../lib/github-app-credential-store.js';
import { exchangeManifestCode, type ExchangeResult } from '../../../lib/github-app-exchange.js';
import {
  buildManifest, isGitHubLogin, manifestFormAction, unknownOptionalRows, type AppOwner, type GitHubAppManifest,
} from '../../../lib/github-app-manifest.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { peerWords } from '../../../lib/trial/shared-things.js';
import { activateGitHubApp } from './github-app-activation.js';
import { runGitHubAppCheck } from './github-app-check-service.js';

export const PENDING_CONNECT_TTL_MS = 3_600_000;
export const START_PATH = '/oauth/github-app/start';
export const CALLBACK_PATH = '/oauth/github-app/callback';
export const RELAY_TIMEOUT_MS = 15_000;
export const INSTALL_POLL_MS = 5_000;
/** The pace once the first 30 minutes are over and a dashboard still shows the App as waiting. */
export const INSTALL_SLOW_POLL_MS = 60_000;
export const INSTALL_WATCH_MS = 30 * 60_000;

/** Binds that accept a connection on localhost, as in account-sign-in.ts. */
const LOOPBACK_BINDS = new Set(['0.0.0.0', '::', '127.0.0.1', 'localhost']);

export const CONNECT_EXPIRED_MESSAGE = 'The setup link expired. Connect GitHub again.';
export const RELAY_UNREACHABLE_MESSAGE = 'Could not reach smee.io. Try again.';
export const ALREADY_SET_UP_MESSAGE = 'A GitHub App is already set up on this machine.';
export const UNKNOWN_OPTIONAL_MESSAGE = 'This is not an optional permission or event.';

export interface GitHubAppConnectDeps {
  env: NodeJS.ProcessEnv;
  now(): number;
  /** The Overdeck home of this process. */
  home(): string;
  isPeer(): boolean;
  store: {
    readSetupState: () => ReturnType<typeof readSetupState>;
    readMissingAppFile: () => ReturnType<typeof readMissingAppFile>;
    readUnexpectedEntries: () => Promise<string[]>;
    commitNewApp: (app: NewGitHubApp) => Promise<void>;
    writeInstallationId: (id: string) => Promise<void>;
  };
  exchange(code: string): Promise<ExchangeResult>;
  createRelayChannel(): Promise<string>;
  activate(): Promise<void>;
  findInstallation(): Promise<string | null>;
  runCheck(): Promise<void>;
}

export type BeginResult = { ok: true; startUrl: string } | { ok: false; status: 400 | 409 | 502; error: string };

export type CallbackResult =
  | { kind: 'expired' }
  | { kind: 'failed'; message: string; deleteUrl: string | null }
  | { kind: 'succeeded'; slug: string; installUrl: string };

interface PendingConnect {
  key: string;
  state: string;
  owner: AppOwner;
  relayUrl: string;
  startUrl: string;
  manifest: GitHubAppManifest;
  createdAt: number;
}

const IDLE: GitHubAppConnectView = { state: 'idle', startUrl: null, message: null, deleteUrl: null };

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();
const statesMatch = (received: string, expected: string): boolean => timingSafeEqual(digest(received), digest(expected));
const ownerKey = (owner: AppOwner): string => `${owner.kind}:${owner.login?.toLowerCase() ?? ''}`;
/** The owner plus the sorted, de-duplicated picks (D-6): other picks for the same owner get another slot. */
const requestKey = (owner: AppOwner, optional: readonly string[]): string => `${ownerKey(owner)}|${[...new Set(optional)].sort().join(',')}`;

export const installUrlFor = (slug: string): string => `https://github.com/apps/${slug}/installations/new`;

/** Where the user deletes the App; their list of Apps when its slug is not known. */
function deleteUrlFor(owner: AppOwner, slug: string | null): string {
  const base = owner.kind === 'organization' ? `https://github.com/organizations/${owner.login}/settings/apps` : 'https://github.com/settings/apps';
  return slug === null ? base : `${base}/${slug}/advanced`;
}

function exchangeMessage(result: Extract<ExchangeResult, { ok: false }>): string {
  switch (result.reason) {
    case 'bad-code':
      return 'GitHub sent a setup code that Overdeck cannot use.';
    case 'refused':
      return `GitHub refused the setup code (${result.status}).`;
    case 'unreachable':
      return 'Overdeck could not reach GitHub to finish the setup.';
    case 'bad-answer':
      return 'GitHub\'s answer did not hold everything the App needs.';
  }
}

function writeMessage(error: unknown): string {
  if (error instanceof GitHubAppAlreadyConfiguredError || error instanceof GitHubAppDirNotEmptyError) return error.message;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return `Overdeck could not save the App's files${typeof code === 'string' ? ` (${code})` : ''}.`;
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class GitHubAppConnectService {
  private pending: PendingConnect | null = null;
  private starting: { key: string; result: Promise<BeginResult> } | null = null;
  private completing = false;
  private last: GitHubAppConnectView = IDLE;
  private watch: ReturnType<typeof setTimeout> | null = null;
  private fastWatchEndsAt: number | null = null;
  /** Bumped on every `open()`: an `open()` whose token is no longer current never overwrites a newer one's slot. */
  private startSeq = 0;

  constructor(private readonly deps: GitHubAppConnectDeps) {}

  /** Why this dashboard cannot create an App, apart from one that is already there. */
  private processProblem(): string | null {
    if (this.deps.isPeer()) return peerWords('This is a second dashboard. Connect GitHub from the main one.');
    if (resolve(this.deps.home()) !== dirname(APP_DIR)) {
      return `This dashboard uses another Overdeck home. Connect GitHub from the dashboard that uses ${dirname(APP_DIR)}.`;
    }
    const host = this.deps.env.HOST;
    if (host !== undefined && !LOOPBACK_BINDS.has(host)) {
      return 'This dashboard does not listen on localhost, so GitHub cannot return to it.';
    }
    return null;
  }

  /** The reason `begin` would refuse with 409, or null. */
  async blockedReason(): Promise<string | null> {
    const problem = this.processProblem();
    if (problem !== null) return problem;
    const state = await this.deps.store.readSetupState();
    if (state === 'none') {
      // FR-7: any App file refuses, not only the id and the key.
      const unexpected = await this.deps.store.readUnexpectedEntries();
      return unexpected.length > 0 ? new GitHubAppDirNotEmptyError(APP_DIR, unexpected).message : null;
    }
    if (state !== 'incomplete') return ALREADY_SET_UP_MESSAGE;
    return `The GitHub App setup is incomplete: ${await this.deps.store.readMissingAppFile()} is missing in ${APP_DIR}.`;
  }

  async begin(owner: AppOwner, optional: readonly string[] = []): Promise<BeginResult> {
    if (owner.login === null ? owner.kind !== 'user' : !isGitHubLogin(owner.login)) {
      return { ok: false, status: 400, error: 'This is not a valid GitHub login.' };
    }
    if (unknownOptionalRows(optional).length > 0) return { ok: false, status: 400, error: UNKNOWN_OPTIONAL_MESSAGE };
    const blocked = await this.blockedReason();
    if (blocked !== null) return { ok: false, status: 409, error: blocked };
    if (this.completing) return { ok: false, status: 409, error: 'Overdeck is finishing a GitHub setup. Wait a moment.' };

    // Two clicks with the same owner and picks get the same link, so the second never strands an App the first one creates.
    const key = requestKey(owner, optional);
    const pending = this.livePending();
    if (pending && pending.key === key) return { ok: true, startUrl: pending.startUrl };
    if (this.starting?.key === key) return this.starting.result;
    const token = ++this.startSeq;
    const result = this.open(owner, optional, key, token);
    this.starting = { key, result };
    try {
      return await result;
    } finally {
      if (this.starting?.result === result) this.starting = null;
    }
  }

  private async open(owner: AppOwner, optional: readonly string[], key: string, token: number): Promise<BeginResult> {
    let relayUrl: string;
    try {
      relayUrl = await withTimeout(this.deps.createRelayChannel(), RELAY_TIMEOUT_MS);
      if (!relayUrl.startsWith('https://smee.io/')) throw new Error('not a smee.io channel');
    } catch {
      return { ok: false, status: 502, error: RELAY_UNREACHABLE_MESSAGE };
    }
    // A newer begin() already opened its own slot while this one waited on the relay; never clobber it.
    if (token !== this.startSeq) return { ok: false, status: 409, error: 'A newer GitHub setup started. Use that link.' };
    const state = randomBytes(32).toString('hex');
    const origin = `http://localhost:${Number.parseInt(this.deps.env.API_PORT ?? this.deps.env.PORT ?? '3011', 10)}`;
    const startUrl = `${origin}${START_PATH}?state=${state}`;
    const manifest = buildManifest({ owner, suffix: randomBytes(3).toString('hex'), relayUrl, redirectUrl: `${origin}${CALLBACK_PATH}`, optional });
    this.pending = { key, state, owner, relayUrl, startUrl, manifest, createdAt: this.deps.now() };
    return { ok: true, startUrl };
  }

  /** The form for GitHub, or null for a wrong or expired state. Loading it again works. */
  startPage(state: string): { action: string; manifest: GitHubAppManifest } | null {
    const pending = this.livePending();
    if (!pending || !statesMatch(state, pending.state)) return null;
    return { action: manifestFormAction(pending.owner, pending.state), manifest: pending.manifest };
  }

  async complete(query: URLSearchParams): Promise<CallbackResult> {
    const pending = this.livePending();
    if (!pending || !statesMatch(query.get('state') ?? '', pending.state)) return { kind: 'expired' };
    // Single use: the slot is gone before any network call.
    this.pending = null;
    this.completing = true;
    this.last = { ...IDLE, state: 'pending' };
    try {
      return await this.finish(pending, query.get('code') ?? '');
    } finally {
      this.completing = false;
    }
  }

  private async finish(pending: PendingConnect, code: string): Promise<CallbackResult> {
    // GitHub has created the App by now, so every failure says where to delete it.
    if (await this.deps.store.readSetupState() !== 'none') return this.fail(ALREADY_SET_UP_MESSAGE, deleteUrlFor(pending.owner, null));
    const exchanged = await this.deps.exchange(code);
    if (!exchanged.ok) return this.fail(exchangeMessage(exchanged), deleteUrlFor(pending.owner, exchanged.slug));
    const { appId, slug, privateKey, webhookSecret, owner } = exchanged.app;
    try {
      await this.deps.store.commitNewApp({ appId, slug, privateKey, webhookSecret, smeeUrl: pending.relayUrl });
    } catch (error) {
      const appOwner: AppOwner = { kind: owner.type === 'Organization' ? 'organization' : 'user', login: owner.login };
      return this.fail(writeMessage(error), deleteUrlFor(appOwner, slug));
    }
    // The page does not wait for this: it asks GitHub about every project.
    void this.deps.activate().catch(() => undefined);
    this.fastWatchEndsAt = null;
    this.watchInstallation();
    this.last = { ...IDLE, state: 'succeeded', message: `GitHub App ${slug} created.` };
    return { kind: 'succeeded', slug, installUrl: installUrlFor(slug) };
  }

  /**
   * Looks for the installation every 5 s for 30 minutes while the App is created but not
   * installed. An open dashboard calls this on every read, so a watch that starts again later looks
   * once a minute. Does nothing while a watch runs, and nothing in a dashboard that may not write.
   */
  watchInstallation(): void {
    if (this.watch !== null || this.processProblem() !== null) return;
    const endsAt = this.deps.now() + INSTALL_WATCH_MS;
    this.fastWatchEndsAt ??= endsAt;
    const pace = this.deps.now() < this.fastWatchEndsAt ? INSTALL_POLL_MS : INSTALL_SLOW_POLL_MS;
    const poll = async (): Promise<void> => {
      let done = false;
      try {
        done = await this.lookForInstallation();
      } catch (error) {
        console.warn(`[github-app] could not look for the installation: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.watch = null;
      if (!done && this.deps.now() < endsAt) next();
    };
    const next = (): void => {
      this.watch = setTimeout(() => { void poll(); }, pace);
      this.watch.unref?.();
    };
    next();
  }

  /** True when there is nothing left to look for. */
  private async lookForInstallation(): Promise<boolean> {
    if (await this.deps.store.readSetupState() !== 'created') return true;
    const id = await this.deps.findInstallation();
    if (id === null) return false;
    await this.deps.store.writeInstallationId(id);
    await this.deps.activate();
    await this.deps.runCheck();
    return true;
  }

  stop(): void {
    if (this.watch !== null) clearTimeout(this.watch);
    this.watch = null;
  }

  view(canConnect: boolean): GitHubAppConnectView {
    const pending = this.livePending();
    if (pending) return { ...IDLE, state: 'pending', startUrl: canConnect ? pending.startUrl : null };
    return this.last;
  }

  private livePending(): PendingConnect | null {
    if (this.pending && this.deps.now() - this.pending.createdAt >= PENDING_CONNECT_TTL_MS) {
      this.pending = null;
      this.last = { ...IDLE, state: 'failed', message: CONNECT_EXPIRED_MESSAGE };
    }
    return this.pending;
  }

  private fail(message: string, deleteUrl: string): CallbackResult {
    this.last = { ...IDLE, state: 'failed', message, deleteUrl };
    return { kind: 'failed', message, deleteUrl };
  }
}

export function defaultGitHubAppConnectDeps(): GitHubAppConnectDeps {
  return {
    env: process.env,
    now: () => Date.now(),
    home: getOverdeckHome,
    isPeer: () => isPeerDashboardProcess(),
    store: {
      readSetupState: () => readSetupState(),
      readMissingAppFile: () => readMissingAppFile(),
      readUnexpectedEntries: () => readUnexpectedEntries(),
      commitNewApp: (app) => commitNewApp(app),
      writeInstallationId: (id) => writeInstallationId(id),
    },
    exchange: (code) => exchangeManifestCode(code),
    createRelayChannel: async () => (await import('smee-client')).default.createChannel(),
    activate: activateGitHubApp,
    findInstallation: () => findHomeInstallationId(),
    runCheck: runGitHubAppCheck,
  };
}

let singleton: GitHubAppConnectService | null = null;

export function gitHubAppConnectService(): GitHubAppConnectService {
  singleton ??= new GitHubAppConnectService(defaultGitHubAppConnectDeps());
  return singleton;
}

/** Tests give the routes a service with fakes; null goes back to the real one. */
export function setGitHubAppConnectServiceForTests(service: GitHubAppConnectService | null): void {
  singleton?.stop();
  singleton = service;
}
