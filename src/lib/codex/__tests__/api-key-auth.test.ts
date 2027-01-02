/** PAN-8474 D-11: the sign-in file of an agent's own Codex home. */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { seedCodexAuth } from '../api-key-auth.js';

const KEY = ['sk', 'agent', 'home'].join('-');
const signIn = (n: number) => JSON.stringify({
  tokens: { access_token: `a${n}`, id_token: 'i', refresh_token: `r${n}`, account_id: 'acct' },
  last_refresh: `2026-12-0${n}T00:00:00Z`,
});

let base: string;
let home: string;
let user: string;
const read = (path: string) => readFileSync(path, 'utf8');

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'api-key-auth-'));
  mkdirSync(join(base, 'agent'));
  mkdirSync(join(base, 'user'));
  home = join(base, 'agent', 'auth.json');
  user = join(base, 'user', 'auth.json');
});
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

describe.each([['POSIX', false], ['Windows', true]] as const)('seedCodexAuth on %s', (_name, windows) => {
  const seed = (apiKey?: string) => seedCodexAuth(home, user, { windows, apiKey });

  it('writes the key only into the agent home, for its owner only', () => {
    seed(KEY);
    expect(JSON.parse(read(home))).toEqual({ auth_mode: 'apikey', OPENAI_API_KEY: KEY });
    expect(statSync(home).mode & 0o777).toBe(0o600);
    expect(existsSync(user)).toBe(false);
    expect(readdirSync(join(base, 'agent'))).toEqual(['auth.json']);
  });

  it('leaves the user file unchanged when an earlier launch linked it, and goes back to it without a key', () => {
    writeFileSync(user, signIn(1));
    seed();
    expect(read(home)).toBe(signIn(1));

    seed(KEY);
    expect(lstatSync(home).isSymbolicLink()).toBe(false);
    expect(read(home)).toContain(KEY);
    expect(read(user)).toBe(signIn(1));

    writeFileSync(user, signIn(2));
    seed();
    expect(read(home)).toBe(signIn(2));
    expect(lstatSync(home).isSymbolicLink()).toBe(!windows);
  });

  it('removes the key of an earlier launch when there is neither a key nor a sign-in', () => {
    seed(KEY);
    seed();
    expect(existsSync(home)).toBe(false);
  });

  it('removes that key also when the user file cannot be read as a sign-in', () => {
    seed(KEY);
    writeFileSync(user, '{');
    seed();
    expect(existsSync(home) ? read(home) : '').not.toContain(KEY);
  });

  it('shares an API key that the user gave Codex itself', () => {
    const own = JSON.stringify({ OPENAI_API_KEY: KEY });
    writeFileSync(user, own);
    seed();
    seed();
    expect(read(home)).toBe(own);
    expect(read(user)).toBe(own);
  });
});

it('names no key when the file cannot be written', () => {
  rmSync(join(base, 'agent'), { recursive: true });
  let message = '';
  try {
    seedCodexAuth(home, user, { windows: false, apiKey: KEY });
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain('ENOENT');
  expect(message).not.toContain(KEY);
});
