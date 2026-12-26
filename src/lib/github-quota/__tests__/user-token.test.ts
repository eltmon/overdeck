/** PAN-5972: the token sent to github.com is github.com's, whatever host is the default of `gh`. */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { flushLedgerWrites } from '../ledger.js';
import { forgetGhUserToken, getGhUserToken } from '../user-token.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-user-token-'));
  vi.stubEnv('OVERDECK_HOME', home);
  writeFileSync(join(home, 'gh'), '#!/bin/sh\necho "$@"\n');
  chmodSync(join(home, 'gh'), 0o755);
  vi.stubEnv('PATH', `${home}:${process.env.PATH}`);
  forgetGhUserToken();
});
afterEach(async () => {
  forgetGhUserToken();
  await flushLedgerWrites();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('asks gh for the token of github.com', async () => {
  expect(await getGhUserToken()).toBe('auth token --hostname github.com');
});
