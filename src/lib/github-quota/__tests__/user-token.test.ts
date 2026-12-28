/** PAN-5972: the token sent to github.com is github.com's, whatever host is the default of `gh`. */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { flushLedgerWrites } from '../ledger.js';
import { NO_SIGN_IN } from '../../user-access.js';
import { applyUserAccess } from '../../env-loader.js';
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

it('gives null for the stand-in token, without asking gh (PAN-7850)', async () => {
  vi.stubEnv('GH_TOKEN', NO_SIGN_IN);
  const read = vi.fn(async () => 'never');
  expect(await getGhUserToken(read)).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

it('gives the GITHUB_TOKEN of the home\'s own env file (PAN-7850)', async () => {
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR']) vi.stubEnv(name, undefined);
  writeFileSync(join(home, '.overdeck.env'), 'GITHUB_TOKEN=own-token\n');
  // As gh does: GH_TOKEN wins.
  writeFileSync(join(home, 'gh'), '#!/bin/sh\necho "${GH_TOKEN:-$GITHUB_TOKEN}"\n');
  const env: NodeJS.ProcessEnv = {};
  applyUserAccess(env);
  expect(env.GH_TOKEN).toBeUndefined();
  vi.stubEnv('GITHUB_TOKEN', env.GITHUB_TOKEN);
  expect(await getGhUserToken()).toBe('own-token');
});
