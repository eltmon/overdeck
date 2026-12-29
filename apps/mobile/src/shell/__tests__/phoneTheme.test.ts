import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  APPEARANCE_PATH,
  APPLIED_THEME_KEY,
  choosePhoneTheme,
  followMachine,
  forgetMatchedTheme,
  keepMatchedThemes,
  machineKey,
  MATCHED_THEMES_KEY,
  phoneTheme,
  readMatchedTheme,
  reloadPhoneTheme,
  setMatchComputer,
  THEME_READ_TIMEOUT_MS,
} from '../phoneTheme';

const html = document.documentElement;
const A = machineKey('dev-1', 'env-a');
const B = machineKey('dev-1', 'env-b');

/** One request that the test answers. */
interface Call { signal: AbortSignal; answer(status: number, body?: unknown): Promise<void>; fail(): Promise<void> }
let calls: Call[];

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  reloadPhoneTheme();
  calls = [];
  // Ignores the signal, as a slow channel may: the module must not depend on it.
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    calls.push({
      signal: init.signal!,
      answer: async (status, body) => {
        resolve(new Response(body === undefined ? 'no JSON' : JSON.stringify(body), { status }));
        await flush();
      },
      fail: async () => {
        reject(new TypeError('Failed to fetch'));
        await flush();
      },
    });
  })));
});
afterEach(() => {
  reloadPhoneTheme();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A phone that matches machine A, with Iris as its own theme. */
function matching(machine = A): void {
  choosePhoneTheme('iris');
  followMachine(machine);
  setMatchComputer(true);
}

async function confirmed(theme: string, machine = A): Promise<void> {
  matching(machine);
  readMatchedTheme();
  await calls.at(-1)!.answer(200, { theme });
}

/** What a new launch finds in the storage. */
const relaunch = () => {
  html.removeAttribute('data-theme');
  reloadPhoneTheme();
};

describe('Match computer', () => {
  it('is off by default with Broadsheet, and then sends nothing', () => {
    followMachine(A);
    readMatchedTheme();
    expect(phoneTheme()).toMatchObject({ manual: 'broadsheet', theme: 'broadsheet', matchComputer: false, source: 'phone' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends nothing when it is turned on: only an open machine is asked', () => {
    matching();
    expect(fetch).not.toHaveBeenCalled();
    expect(phoneTheme()).toMatchObject({ theme: 'iris', source: 'phone', problem: null });
  });

  it('ac3: reads the theme once with a plain GET and keeps it for a launch without a network', async () => {
    await confirmed('kiln');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(APPEARANCE_PATH, { signal: expect.any(AbortSignal), cache: 'no-store' });
    expect(phoneTheme()).toMatchObject({ manual: 'iris', theme: 'kiln', source: 'computer', problem: null });
    expect(html.dataset.theme).toBe('kiln');
    // Only the machine's key and the id.
    expect(JSON.parse(localStorage.getItem(MATCHED_THEMES_KEY)!)).toEqual({ [A]: 'kiln' });

    relaunch();
    expect(html.dataset.theme).toBe('kiln');
    expect(phoneTheme().source).toBe('computer');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([403, 404, 405])('ac2: an older computer (%i) gives the theme of this phone, says why, and is not asked again', async (status) => {
    await confirmed('kiln');
    readMatchedTheme();
    await calls[1]!.answer(status, { error: 'x' });
    expect(phoneTheme()).toMatchObject({ theme: 'iris', source: 'phone', problem: 'older', matchComputer: true });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    relaunch();
    expect(phoneTheme()).toMatchObject({ theme: 'iris', problem: 'older' });
  });

  it.each([{ theme: 'aurora' }, { theme: 'toString' }, { theme: 7 }, {}, null, undefined])('ac2: an answer without a known theme (%j) gives the theme of this phone and says why', async (body) => {
    matching();
    readMatchedTheme();
    await calls[0]!.answer(200, body);
    expect(phoneTheme()).toMatchObject({ theme: 'iris', source: 'phone', problem: 'unknown', matchComputer: true });
    expect(html.dataset.theme).toBe('iris');
  });

  it('ac3: no answer in time keeps the last theme, says so and does not try again; the next read clears it', async () => {
    await confirmed('kiln');
    readMatchedTheme();
    await vi.advanceTimersByTimeAsync(THEME_READ_TIMEOUT_MS - 1);
    expect(phoneTheme().problem).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(phoneTheme()).toMatchObject({ theme: 'kiln', source: 'computer', problem: 'unread' });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetch).toHaveBeenCalledTimes(2);

    // The late answer of the read that timed out.
    await calls[1]!.answer(200, { theme: 'kelp' });
    expect(phoneTheme().theme).toBe('kiln');

    readMatchedTheme();
    await calls[2]!.answer(200, { theme: 'rosewood' });
    expect(phoneTheme()).toMatchObject({ theme: 'rosewood', problem: null });
  });

  it('a failed read or a server error without an earlier answer gives the theme of this phone', async () => {
    matching();
    readMatchedTheme();
    await calls[0]!.fail();
    expect(phoneTheme()).toMatchObject({ theme: 'iris', source: 'phone', problem: 'unread' });
    readMatchedTheme();
    await calls[1]!.answer(500, { theme: 'kiln' });
    expect(phoneTheme()).toMatchObject({ theme: 'iris', source: 'phone', problem: 'unread' });
  });

  it('ac3: a late answer of machine A never changes B, and A\'s theme leaves the page before B answers', async () => {
    await confirmed('kiln');
    readMatchedTheme();
    followMachine(B);
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(html.dataset.theme).toBe('iris');
    // The next page load starts from this key.
    expect(localStorage.getItem(APPLIED_THEME_KEY)).toBe('iris');

    readMatchedTheme();
    await calls[1]!.answer(200, { theme: 'rosewood' });
    expect(phoneTheme()).toMatchObject({ theme: 'iris', source: 'phone' });
    await calls[2]!.answer(200, { theme: 'kelp' });
    expect(phoneTheme().theme).toBe('kelp');

    // Each machine keeps its own last answer.
    followMachine(A);
    expect(phoneTheme().theme).toBe('kiln');
  });

  it('a manual choice, turning it off or ending the read makes a late answer void', async () => {
    for (const end of [() => choosePhoneTheme('graphite'), () => setMatchComputer(false)]) {
      matching();
      readMatchedTheme();
      end();
      await calls.at(-1)!.answer(200, { theme: 'kiln' });
      expect(phoneTheme().source).toBe('phone');
      expect(html.dataset.theme).not.toBe('kiln');
      expect(JSON.parse(localStorage.getItem(MATCHED_THEMES_KEY)!)).toEqual({});
    }
    matching();
    readMatchedTheme()();
    await calls.at(-1)!.answer(200, { theme: 'kiln' });
    expect(phoneTheme()).toMatchObject({ theme: 'iris', problem: null });
  });

  it('ac3: a computer that removed this phone, a forgotten machine and another account leave no theme behind', async () => {
    await confirmed('kiln');
    readMatchedTheme();
    await calls[1]!.answer(401);
    expect(phoneTheme()).toMatchObject({ theme: 'iris', source: 'phone', problem: null });

    await confirmed('kiln');
    forgetMatchedTheme(A);
    expect(html.dataset.theme).toBe('iris');

    await confirmed('kiln');
    keepMatchedThemes([B]);
    expect(phoneTheme()).toMatchObject({ theme: 'iris', machine: null });

    await confirmed('kiln');
    keepMatchedThemes([machineKey('dev-2', 'env-a')]);
    expect(localStorage.getItem(MATCHED_THEMES_KEY)).toBe('{}');
  });

  it('ac3: after sign-out has cleared the storage everything is the default, also after a late answer', async () => {
    await confirmed('kiln');
    readMatchedTheme();
    localStorage.clear();
    reloadPhoneTheme();
    await calls[1]!.answer(200, { theme: 'kelp' });
    expect(phoneTheme()).toMatchObject({ manual: 'broadsheet', theme: 'broadsheet', matchComputer: false, machine: null });
    expect(html.dataset.theme).toBe('broadsheet');
  });

  it('drops damaged stored answers', () => {
    matching();
    for (const damaged of ['{', '7', 'null', JSON.stringify({ [A]: 'aurora' }), JSON.stringify({ [A]: { theme: 'kiln' } })]) {
      localStorage.setItem(MATCHED_THEMES_KEY, damaged);
      relaunch();
      expect(phoneTheme()).toMatchObject({ theme: 'iris', source: 'phone', problem: null });
    }
  });
});
