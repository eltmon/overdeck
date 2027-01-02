/** PAN-8322: a conversation's copy of the Codex sign-in and `~/.codex/auth.json` stay in step on Windows. */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsMock = vi.hoisted(() => ({ renameError: undefined as string | undefined, readError: undefined as string | undefined, reads: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const fail = (code: string) => { throw Object.assign(new Error(code), { code }); };
  return {
    ...actual,
    renameSync: (from: string, to: string) => (fsMock.renameError ? fail(fsMock.renameError) : actual.renameSync(from, to)),
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      fsMock.reads += 1;
      return fsMock.readError ? fail(fsMock.readError) : actual.readFileSync(...args);
    },
  };
});

import { startCodexAuthSync, syncCodexAuthCopy } from '../auth-sync.js';

/** Built here, so that no file of the repository holds anything that looks like a token. */
const signIn = (refresh: number, account = 'one') => JSON.stringify({
  tokens: { access_token: `access-${refresh}`, id_token: `id-${refresh}`, refresh_token: `refresh-${refresh}`, account_id: account },
  last_refresh: new Date(Date.UTC(2027, 0, refresh)).toISOString(),
});

let dir: string;
let copy: string;
let native: string;
const read = (path: string) => readFileSync(path, 'utf8');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-8322-auth-'));
  copy = join(dir, 'copy.json');
  native = join(dir, 'native.json');
  Object.assign(fsMock, { renameError: undefined, readError: undefined, reads: 0 });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('syncCodexAuthCopy', () => {
  it('the newer refresh wins in both directions', () => {
    writeFileSync(native, signIn(1));
    writeFileSync(copy, signIn(2));
    expect(syncCodexAuthCopy(copy, native)).toBe('pull');
    expect(read(native)).toBe(signIn(2));

    writeFileSync(native, signIn(3));
    expect(syncCodexAuthCopy(copy, native)).toBe('push');
    expect(read(copy)).toBe(signIn(3));
    expect(syncCodexAuthCopy(copy, native)).toBe('none');
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).sort()).toEqual(['copy.json', 'native.json']);
  });

  it('another account in the native file wins', () => {
    writeFileSync(native, signIn(1, 'two'));
    writeFileSync(copy, signIn(2, 'one'));
    expect(syncCodexAuthCopy(copy, native)).toBe('push');
    expect(read(copy)).toBe(signIn(1, 'two'));
  });

  it('a missing or an unreadable copy is replaced', () => {
    writeFileSync(native, signIn(1));
    expect(syncCodexAuthCopy(copy, native)).toBe('push');
    writeFileSync(copy, '{"tokens":');
    expect(syncCodexAuthCopy(copy, native)).toBe('push');
    expect(read(copy)).toBe(signIn(1));
  });

  it('does nothing without a native file', () => {
    writeFileSync(copy, signIn(1));
    expect(syncCodexAuthCopy(copy, native)).toBe('none');
    expect(readdirSync(dir)).toEqual(['copy.json']);
  });

  it.each(['EPERM', 'EBUSY', 'EACCES'])('leaves the target when Windows holds it (%s)', (code) => {
    writeFileSync(native, signIn(1));
    writeFileSync(copy, signIn(2));
    fsMock.renameError = code;
    expect(syncCodexAuthCopy(copy, native)).toBe('none');
    expect(read(native)).toBe(signIn(1));
    expect(readdirSync(dir).sort()).toEqual(['copy.json', 'native.json']);

    // A file that cannot be read now is not a missing one.
    Object.assign(fsMock, { renameError: undefined, readError: code });
    expect(syncCodexAuthCopy(copy, native)).toBe('none');
    fsMock.readError = undefined;
    expect(read(copy)).toBe(signIn(2));
  });
});

describe('startCodexAuthSync', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); });

  it('syncs within one second and stops', () => {
    writeFileSync(native, signIn(1));
    const stop = startCodexAuthSync(copy, native);
    expect(read(copy)).toBe(signIn(1));

    writeFileSync(copy, signIn(2));
    vi.advanceTimersByTime(1_000);
    expect(read(native)).toBe(signIn(2));

    writeFileSync(native, signIn(3));
    vi.advanceTimersByTime(1_000);
    expect(read(copy)).toBe(signIn(3));

    // The last step takes a refresh of the last second along.
    writeFileSync(copy, signIn(4));
    stop();
    expect(read(native)).toBe(signIn(4));
    writeFileSync(copy, signIn(5));
    vi.advanceTimersByTime(10_000);
    expect(read(native)).toBe(signIn(4));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tries again while Windows holds the file, and reads nothing while nothing changed', () => {
    writeFileSync(native, signIn(1));
    writeFileSync(copy, signIn(2));
    fsMock.renameError = 'EBUSY';
    const stop = startCodexAuthSync(copy, native);
    vi.advanceTimersByTime(3_000);
    expect(read(native)).toBe(signIn(1));
    fsMock.renameError = undefined;
    vi.advanceTimersByTime(1_000);
    expect(read(native)).toBe(signIn(2));

    vi.advanceTimersByTime(1_000);
    fsMock.reads = 0;
    vi.advanceTimersByTime(60_000);
    expect(fsMock.reads).toBe(0);
    utimesSync(copy, new Date(), new Date(Date.now() + 5_000));
    vi.advanceTimersByTime(1_000);
    expect(fsMock.reads).toBe(2);
    stop();
  });

  it('leaves an API key of its own alone, and syncs one that the native file holds too (PAN-8474)', () => {
    const keyFile = JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: ['sk', 'sync'].join('-') });
    writeFileSync(native, signIn(1));
    writeFileSync(copy, keyFile);
    startCodexAuthSync(copy, native)();
    expect(vi.getTimerCount()).toBe(0);
    expect(read(copy)).toBe(keyFile);
    expect(read(native)).toBe(signIn(1));

    writeFileSync(native, keyFile);
    const stop = startCodexAuthSync(copy, native);
    writeFileSync(native, signIn(2));
    vi.advanceTimersByTime(1_000);
    expect(read(copy)).toBe(signIn(2));
    stop();
  });

  it('has nothing to do for a Codex in the native home', () => {
    writeFileSync(native, signIn(1));
    startCodexAuthSync(native, native)();
    expect(vi.getTimerCount()).toBe(0);
    expect(fsMock.reads).toBe(0);
  });
});
