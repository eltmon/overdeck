import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Cookie } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withCookieMutationLock } from '../cookie-import/mutation-lock.js';
import { LOCAL_EXECUTION_HOST, partitionDirectory } from '../partitions.js';
import { SESSION_COOKIE_FILE, SESSION_COOKIE_SAVE_MS, createSessionCookieKeeper } from '../session-cookies.js';

// PAN-6045 §5.11 / D-7: the session-cookie keeper.

const value = (n: number) => ['fixture', 'session', String(n)].join('-');

const cookie = (name: string, expires: number, domain = 'a.test'): Cookie => ({
  name,
  value: value(name.length),
  domain,
  path: '/',
  expires,
  httpOnly: false,
  secure: true,
  sameSite: 'Lax',
});

function fakeContext(initial: Cookie[] = []) {
  let jar = [...initial];
  return {
    cookies: vi.fn(async () => [...jar]),
    addCookies: vi.fn(async (cookies: ReadonlyArray<Cookie>) => {
      jar = [...jar, ...cookies];
    }),
    set: (cookies: Cookie[]) => {
      jar = cookies;
    },
  };
}

let profilesDir: string;
const snapshotOf = (profileId: string) => join(partitionDirectory(profilesDir, profileId, LOCAL_EXECUTION_HOST), SESSION_COOKIE_FILE);
const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );
const readSnapshot = async (profileId: string) => JSON.parse(await readFile(snapshotOf(profileId), 'utf8')) as { cookies: Cookie[]; savedAt: string };

async function writeSnapshotFile(profileId: string, cookies: Cookie[]) {
  await mkdir(partitionDirectory(profilesDir, profileId, LOCAL_EXECUTION_HOST), { recursive: true });
  await writeFile(snapshotOf(profileId), JSON.stringify({ format: 'overdeck-browser-session-cookies-v1', savedAt: 'x', cookies }));
}

/** Waits until every queued save or restore of the profile has finished. */
const drained = (profileId: string) => withCookieMutationLock(profileId, async () => undefined);

const keeper = (enabled = true) => createSessionCookieKeeper({ profilesDir: () => profilesDir, initialEnabled: () => enabled, warn: () => undefined });

beforeEach(async () => {
  profilesDir = await mkdtemp(join(tmpdir(), 'pan-6045-session-cookies-'));
  await mkdir(partitionDirectory(profilesDir, 'p-1', LOCAL_EXECUTION_HOST), { recursive: true });
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(profilesDir, { recursive: true, force: true });
});

describe('session-cookie keeper', () => {
  it('restores the snapshot before attach returns', async () => {
    const restored = cookie('sid', -1);
    await writeSnapshotFile('p-1', [restored]);
    const context = fakeContext();
    await keeper().attach(context, 'p-1');
    expect(context.addCookies).toHaveBeenCalledExactlyOnceWith([restored]);
  });

  it('saves only session cookies every 30 s with mode 0600, and skips the write when nothing changed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(Date.parse('2026-12-06T12:00:00.000Z'));
    const context = fakeContext([cookie('session', -1), cookie('persistent', 4_000_000_000)]);
    const kept = keeper();
    await kept.attach(context, 'p-1');
    expect(await exists(snapshotOf('p-1'))).toBe(false);

    await vi.advanceTimersByTimeAsync(SESSION_COOKIE_SAVE_MS);
    await drained('p-1');
    const first = await readSnapshot('p-1');
    expect(first.cookies.map((saved) => saved.name)).toEqual(['session']);
    expect((await stat(snapshotOf('p-1'))).mode & 0o777).toBe(0o600);

    await vi.advanceTimersByTimeAsync(SESSION_COOKIE_SAVE_MS);
    await drained('p-1');
    expect(context.cookies).toHaveBeenCalledTimes(2);
    expect((await readSnapshot('p-1')).savedAt).toBe(first.savedAt);
  });

  it('never tracks incognito or isolated contexts', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const kept = keeper();
    const incognito = fakeContext([cookie('s', -1)]);
    const isolated = fakeContext([cookie('s', -1)]);
    await kept.attach(incognito, 'incognito');
    await kept.attach(isolated, 'p-1', 'agent-session-1');
    await vi.advanceTimersByTimeAsync(SESSION_COOKIE_SAVE_MS);
    await drained('p-1');
    expect(incognito.cookies).not.toHaveBeenCalled();
    expect(isolated.cookies).not.toHaveBeenCalled();
    expect(await exists(snapshotOf('p-1'))).toBe(false);
  });

  it('when turned off, attach deletes the snapshot and restores nothing, and setEnabled(false) deletes every snapshot', async () => {
    await writeSnapshotFile('p-1', [cookie('sid', -1)]);
    const off = fakeContext();
    await keeper(false).attach(off, 'p-1');
    expect(off.addCookies).not.toHaveBeenCalled();
    expect(await exists(snapshotOf('p-1'))).toBe(false);

    await writeSnapshotFile('p-1', [cookie('sid', -1)]);
    await writeSnapshotFile('p-2', [cookie('sid', -1)]);
    const kept = keeper(true);
    await kept.setEnabled(false);
    expect(await exists(snapshotOf('p-1'))).toBe(false);
    expect(await exists(snapshotOf('p-2'))).toBe(false);
  });

  it('saves on detach, and deletes the file when no session cookie is left', async () => {
    const context = fakeContext([cookie('sid', -1)]);
    const kept = keeper();
    await kept.attach(context, 'p-1');
    await kept.saveNow('p-1');
    expect((await readSnapshot('p-1')).cookies).toHaveLength(1);
    context.set([]);
    await kept.detach(context, 'p-1');
    expect(await exists(snapshotOf('p-1'))).toBe(false);
  });

  it('reads a snapshot of another format as empty', async () => {
    await mkdir(partitionDirectory(profilesDir, 'p-1', LOCAL_EXECUTION_HOST), { recursive: true });
    await writeFile(snapshotOf('p-1'), '{"format":"other","cookies":[{"name":"x"}]}');
    const context = fakeContext();
    await keeper().attach(context, 'p-1');
    expect(context.addCookies).not.toHaveBeenCalled();
  });
});
