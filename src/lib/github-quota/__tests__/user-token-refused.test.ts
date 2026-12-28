/** PAN-7755: a token that GitHub answered with 401 does not count as signed in, at each place that sends the token of the `gh` user. */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { fetchGhApi } from '../gh-api-fetch.js';
import { githubRest } from '../github-rest.js';
import { githubGraphqlPartial } from '../graphql-partial.js';
import { githubGraphqlWrite } from '../graphql-write.js';
import { flushLedgerWrites } from '../ledger.js';
import { forgetGhUserToken, getGhUserToken, isGhTokenGood } from '../user-token.js';

let home: string;
const ghGives = (token: string): void => {
  writeFileSync(join(home, 'gh'), token ? `#!/bin/sh\necho ${token}\n` : '#!/bin/sh\nexit 1\n');
  chmodSync(join(home, 'gh'), 0o755);
};
const refuse = vi.fn(async () => Response.json({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-token-refused-'));
  vi.stubEnv('OVERDECK_HOME', home);
  vi.stubEnv('PATH', `${home}:${process.env.PATH}`);
  forgetGhUserToken();
});
afterEach(async () => {
  forgetGhUserToken();
  await flushLedgerWrites();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const CALLER = 'dashboard' as const;
it.each<[string, () => Promise<unknown>]>([
  ['a gh api read in the process', () => fetchGhApi(['api', 'repos/o/r/pulls/1'], { timeout: 5_000, maxBuffer: 1e6, caller: CALLER }, { fetchImpl: refuse })],
  ['a REST read', () => githubRest({ caller: CALLER, repo: 'o/r', path: 'repos/o/r/pulls/1' }, { fetchImpl: refuse, installationToken: async () => null })],
  ['a GraphQL read', () => githubGraphqlPartial('query { viewer { login } }', {}, { caller: CALLER }, { fetchImpl: refuse })],
  ['a GraphQL write', () => githubGraphqlWrite('mutation { x }', {}, { caller: CALLER }, { fetchImpl: refuse })],
])('after %s that GitHub refuses, the same token is not good, and a new one is', async (name, ask) => {
  const token = name.replaceAll(' ', '-');
  ghGives(token);
  expect(await isGhTokenGood()).toBe(true);
  await expect(ask()).rejects.toThrow();
  // `gh` does not know that it was refused.
  expect(await getGhUserToken()).toBe(token);
  expect(await isGhTokenGood()).toBe(false);
  ghGives(`new-${token}`);
  forgetGhUserToken();
  expect(await isGhTokenGood()).toBe(true);
});

it('without a token of gh nothing is good', async () => {
  ghGives('');
  expect(await isGhTokenGood()).toBe(false);
});
