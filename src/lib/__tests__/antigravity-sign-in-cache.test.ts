/** How long an answer of `agy login --status` counts (PAN-6434 D6, PAN-8316). */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AGY_SIGN_IN_TTL_MS, AGY_SIGNED_OUT_TTL_MS, checkAgySignIn, resetAgySignInCacheForTests } from '../antigravity-auth.js';

let dir: string;
let binaryPath: string;
const asked = () => (existsSync(join(dir, 'asked')) ? readFileSync(join(dir, 'asked'), 'utf8').length : 0);
const signIn = () => writeFileSync(join(dir, 'signed-in'), '');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agy-cache-'));
  binaryPath = join(dir, 'agy');
  writeFileSync(binaryPath, `#!/bin/sh\nprintf x >> '${dir}/asked'\n[ -e '${dir}/signed-in' ]\n`, { mode: 0o755 });
  resetAgySignInCacheForTests();
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

it('sees a sign-in before the next check of a waiting message, which comes after 5 seconds', async () => {
  expect(AGY_SIGNED_OUT_TTL_MS).toBeLessThan(5_000);
  expect(await checkAgySignIn({ binaryPath })).toBe(false);
  signIn();
  vi.advanceTimersByTime(AGY_SIGNED_OUT_TTL_MS - 1);
  expect(await checkAgySignIn({ binaryPath })).toBe(false);
  expect(asked()).toBe(1);
  vi.advanceTimersByTime(1);
  expect(await checkAgySignIn({ binaryPath })).toBe(true);
  expect(asked()).toBe(2);
});

it('keeps a yes for the whole time, and callers at the same time share one run', async () => {
  signIn();
  expect(await Promise.all([checkAgySignIn({ binaryPath }), checkAgySignIn({ binaryPath })])).toEqual([true, true]);
  vi.advanceTimersByTime(AGY_SIGN_IN_TTL_MS - 1);
  expect(await checkAgySignIn({ binaryPath })).toBe(true);
  expect(asked()).toBe(1);
  vi.advanceTimersByTime(1);
  await checkAgySignIn({ binaryPath });
  expect(asked()).toBe(2);
});
