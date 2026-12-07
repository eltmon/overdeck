// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/cookies/session-restore/browser-session-cookie-snapshot-file.ts @ 6d07da27398c72f494245f6acc335f596c0feaf9
// upstream: src/main/browser/cookies/session-restore/browser-session-cookie-restore.ts @ 6d07da27398c72f494245f6acc335f596c0feaf9
//
// PAN-6045 adaptations (PRD §5.11, D-7, ORCA-12): structure only. Orca tracks Electron
// cookie-change events and seals its file with an OS secret store; Playwright has no cookie-change
// event, so this keeper snapshots a partition's session cookies on a 30 s timer (only when they
// changed) and before a planned close, and restores them when the partition opens again. The file
// is plain JSON, mode 0600, inside the 0700 partition directory, where Chromium already keeps its
// own cookie database (sealing waits for P10's vault). A Chromium crash loses the last 30 s.
/**
 * Session-cookie keeper: Chromium drops cookies without an expiry when a profile closes, so sign-ins
 * that last "until the browser closes" would vanish on every engine or server restart. With
 * "Keep sign-ins that end when the browser closes" on (`browser.keep_session_cookies`, default on),
 * each persistent partition's session cookies are kept in `<partition dir>/overdeck-session-cookies.json`.
 *
 * Incognito and isolated shared contexts are never tracked. Every save and restore runs inside the
 * profile's cookie mutation lock, so a stale snapshot cannot undo a clear or an import (H-4).
 */
import { randomBytes } from 'node:crypto';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { INCOGNITO_BROWSER_PROFILE_ID } from '@overdeck/contracts';
import type { BrowserContext, Cookie } from 'playwright-core';

import { withCookieMutationLock } from './cookie-import/mutation-lock.js';
import { LOCAL_EXECUTION_HOST, partitionDirectory } from './partitions.js';

export const SESSION_COOKIE_SAVE_MS = 30_000;
export const SESSION_COOKIE_FILE = 'overdeck-session-cookies.json';
const SNAPSHOT_FORMAT = 'overdeck-browser-session-cookies-v1';

type KeptContext = Pick<BrowserContext, 'cookies' | 'addCookies'> & {
  readonly on?: (event: 'close', listener: () => void) => unknown;
};

export interface SessionCookieKeeper {
  /** onContextOpen: restores (when enabled) and starts the 30 s save timer; never throws. */
  readonly attach: (context: KeptContext, profileId: string, isolationKey?: string) => Promise<void>;
  /** onContextClosing: saves once and stops the timer. */
  readonly detach: (context: KeptContext, profileId: string) => Promise<void>;
  readonly saveNow: (profileId: string) => Promise<void>;
  /**
   * false: stops every timer and deletes every snapshot under profilesDir. true: starts the timer for
   * every attached partition and saves each once now (their session cookies are still live).
   */
  readonly setEnabled: (enabled: boolean) => Promise<void>;
}

export interface SessionCookieKeeperDeps {
  readonly profilesDir: () => string;
  /** Read once, at first use: `browser.keep_session_cookies`. */
  readonly initialEnabled: () => boolean;
  readonly warn: (message: string, error?: unknown) => void;
}

interface Attached {
  readonly context: KeptContext;
  timer: ReturnType<typeof setInterval> | undefined;
  /** The session cookies last written or restored, to skip a save when nothing changed. */
  lastJson: string | null;
}

const isSessionCookie = (cookie: Cookie) => cookie.expires === -1;

const errorCode = (cause: unknown) =>
  typeof cause === 'object' && cause !== null && 'code' in cause ? (cause as { code?: unknown }).code : undefined;

/** The snapshot's cookies; a missing file, another format or bad JSON reads as none (and is overwritten). */
async function readSnapshot(file: string): Promise<Cookie[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (cause) {
    if (errorCode(cause) === 'ENOENT') return [];
    throw cause;
  }
  try {
    const parsed = JSON.parse(text) as { format?: unknown; cookies?: unknown };
    if (parsed.format !== SNAPSHOT_FORMAT || !Array.isArray(parsed.cookies)) return [];
    return (parsed.cookies as Cookie[]).filter(
      (cookie) => typeof cookie?.name === 'string' && typeof cookie.value === 'string' && typeof cookie.domain === 'string',
    );
  } catch {
    return [];
  }
}

/** Writes atomically (temp + rename) with mode 0600; no cookies deletes the file. */
async function writeSnapshot(file: string, cookies: readonly Cookie[]): Promise<void> {
  if (cookies.length === 0) {
    await rm(file, { force: true });
    return;
  }
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  const body = JSON.stringify({ format: SNAPSHOT_FORMAT, savedAt: new Date().toISOString(), cookies });
  try {
    await writeFile(temp, body, { mode: 0o600 });
    await rename(temp, file);
  } catch (cause) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw cause;
  }
}

/** Restores cookies; one the engine refuses does not stop the rest. */
async function restore(context: KeptContext, cookies: readonly Cookie[]): Promise<void> {
  try {
    await context.addCookies([...cookies]);
  } catch {
    for (const cookie of cookies) await context.addCookies([cookie]).catch(() => undefined);
  }
}

export function createSessionCookieKeeper(deps: SessionCookieKeeperDeps): SessionCookieKeeper {
  const attached = new Map<string, Attached>();
  let enabled: boolean | undefined;
  const isEnabled = () => (enabled ??= deps.initialEnabled());
  const fileOf = (profileId: string) =>
    join(partitionDirectory(deps.profilesDir(), profileId, LOCAL_EXECUTION_HOST), SESSION_COOKIE_FILE);

  const save = async (profileId: string) => {
    const state = attached.get(profileId);
    if (state === undefined || !isEnabled()) return;
    await withCookieMutationLock(profileId, async () => {
      const cookies = (await state.context.cookies()).filter(isSessionCookie);
      const json = JSON.stringify(cookies);
      if (json === state.lastJson) return;
      await writeSnapshot(fileOf(profileId), cookies);
      state.lastJson = json;
    }).catch((error: unknown) => deps.warn('[browser] could not save session cookies:', error));
  };

  const stopTimer = (state: Attached) => {
    if (state.timer !== undefined) clearInterval(state.timer);
    state.timer = undefined;
  };

  const startTimer = (profileId: string, state: Attached) => {
    stopTimer(state);
    state.timer = setInterval(() => void save(profileId), SESSION_COOKIE_SAVE_MS);
    state.timer.unref?.();
  };

  const attach: SessionCookieKeeper['attach'] = async (context, profileId, isolationKey) => {
    if (profileId === INCOGNITO_BROWSER_PROFILE_ID || isolationKey !== undefined) return;
    const previous = attached.get(profileId);
    if (previous) stopTimer(previous);
    const state: Attached = { context, timer: undefined, lastJson: null };
    attached.set(profileId, state);
    context.on?.('close', () => {
      stopTimer(state);
      if (attached.get(profileId) === state) attached.delete(profileId);
    });
    try {
      if (!isEnabled()) {
        await rm(fileOf(profileId), { force: true });
        return;
      }
      await withCookieMutationLock(profileId, async () => {
        const cookies = await readSnapshot(fileOf(profileId));
        if (cookies.length > 0) await restore(context, cookies);
        state.lastJson = JSON.stringify(cookies);
      });
      startTimer(profileId, state);
    } catch (error) {
      deps.warn('[browser] could not restore session cookies:', error);
    }
  };

  const detach: SessionCookieKeeper['detach'] = async (context, profileId) => {
    const state = attached.get(profileId);
    if (state === undefined || state.context !== context) return;
    stopTimer(state);
    await save(profileId);
    if (attached.get(profileId) === state) attached.delete(profileId);
  };

  const setEnabled: SessionCookieKeeper['setEnabled'] = async (value) => {
    enabled = value;
    if (value) {
      for (const [profileId, state] of attached) {
        state.lastJson = null;
        startTimer(profileId, state);
        await save(profileId);
      }
      return;
    }
    for (const state of attached.values()) {
      stopTimer(state);
      state.lastJson = null;
    }
    const entries = await readdir(deps.profilesDir()).catch(() => [] as string[]);
    for (const entry of entries) {
      await rm(join(deps.profilesDir(), entry, SESSION_COOKIE_FILE), { force: true }).catch((error: unknown) =>
        deps.warn('[browser] could not delete a session cookie snapshot:', error),
      );
    }
  };

  return { attach, detach, saveNow: save, setEnabled };
}
