/**
 * PAN-7438: `gh` runs with its request trace on. The trace gives the count, and nobody else sees it.
 * The program on `PATH` prints what gh 2.108.0 printed, with and without `GH_DEBUG=1`.
 */
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests } from '../../network/data-mode.js';
import { isConnectionFailure, isServerAnswer } from '../../network/failure.js';
import { resetNetworkCallsForTests } from '../../network/network-call.js';
import { newWireTally, withWireTally } from '../../network/wire-count.js';
import { flushLedgerWrites, readLedgerWindow } from '../ledger.js';
import { GitHubRateLimitedError } from '../pause-gate.js';
import { readGhTrace, runGh } from '../run-gh.js';

const GIT = '[git remote -v]\n[git config --get-regexp ^remote\\..*\\.gh-resolved$]\n';
const request = (path: string, failure = '') => `* Request at 2026-12-26 16:47:39.302755916 -0500 EST m=+0.026529130
* Request to https://api.github.com/${path}
${failure && `* ${failure}\n`}* Request took 515.664033ms
`;
const REFUSED = 'proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused';
const NO_DNS = 'proxyconnect tcp: dial tcp: lookup nowhere.invalid on 127.0.0.53:53: no such host';
const DNS_END = 'check your internet connection or https://githubstatus.com\n';

/** What a failed `gh` writes, without and with the trace. */
const FAILURES: Record<string, { args: string[]; plain: string; traced: string }> = {
  'a 404': {
    args: ['api', 'repos/o/r/nope'],
    plain: 'gh: Not Found (HTTP 404)\n',
    traced: `${request('repos/o/r/nope')}gh: Not Found (HTTP 404)\n`,
  },
  'a GraphQL error': {
    args: ['issue', 'view', '9'],
    plain: 'GraphQL: Could not resolve to an issue or pull request with the number of 9. (repository.issue)\n',
    traced: `${GIT}${request('graphql')}GraphQL: Could not resolve to an issue or pull request with the number of 9. (repository.issue)\n`,
  },
  'a rate-limit refusal': {
    args: ['pr', 'view', '9'],
    plain: 'GraphQL: API rate limit already exceeded for user ID 1.\n',
    traced: `${GIT}${request('graphql')}GraphQL: API rate limit already exceeded for user ID 1.\n`,
  },
  'a refused connection': {
    args: ['pr', 'list'],
    plain: `Post "https://api.github.com/graphql": ${REFUSED}\n`,
    traced: `${GIT}${request('graphql', REFUSED)}Post "https://api.github.com/graphql": ${REFUSED}\n`,
  },
  'no DNS': {
    args: ['api', 'user'],
    plain: `error connecting to nowhere.invalid\n${DNS_END}`,
    traced: `${request('user', NO_DNS)}error connecting to nowhere.invalid\nlookup nowhere.invalid on 127.0.0.53:53: no such host\n${DNS_END}`,
  },
};

let home: string;

/** Puts a `gh` at the front of `PATH` that prints `traced` when tracing is on, else `plain`. */
async function installGh(output: { plain: string; traced: string; stdout?: string; exit?: number }): Promise<void> {
  await writeFile(join(home, 'plain'), output.plain);
  await writeFile(join(home, 'traced'), output.traced);
  await writeFile(join(home, 'stdout'), output.stdout ?? '');
  await writeFile(join(home, 'gh'), `#!/bin/sh
cat '${home}/stdout'
if [ "$GH_DEBUG" = 1 ]; then cat '${home}/traced' >&2; else cat '${home}/plain' >&2; fi
exit ${output.exit ?? 0}
`);
  await chmod(join(home, 'gh'), 0o755);
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'gh-trace-'));
  vi.stubEnv('OVERDECK_HOME', home);
  vi.stubEnv('PATH', `${home}${delimiter}${process.env.PATH}`);
  vi.stubEnv('GH_DEBUG', '');
  resetBreakersForTests();
  resetDataModeForTests();
  resetNetworkCallsForTests();
});
afterEach(async () => {
  await flushLedgerWrites();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

async function count(run: () => Promise<unknown>) {
  const tally = newWireTally();
  await withWireTally(tally, run);
  return tally;
}

describe('the count of a gh command', () => {
  // `pr-cache` waits among the background children, `merge` starts at once.
  it.each(['pr-cache', 'merge'] as const)('is 2 requests and 1 connection for a list of two pages (%s)', async (caller) => {
    await installGh({ plain: '', traced: `${GIT}${request('graphql')}${request('graphql')}`, stdout: '[]' });
    let answer: unknown;
    const tally = await count(async () => { answer = await runGh(['pr', 'list', '--limit', '120'], { caller }); });
    expect(tally).toEqual({ requests: 2, connections: 1, estimated: false });
    expect(answer).toEqual({ stdout: '[]', stderr: '' });
  });

  it('is 0 for gh auth token, which reads a file', async () => {
    await installGh({ plain: '', traced: '', stdout: 'token\n' });
    expect(await count(() => runGh(['auth', 'token'], { caller: 'merge' }))).toEqual({ requests: 0, connections: 0, estimated: false });
  });

  it('is 1, marked as estimated, for a success without a trace', async () => {
    await installGh({ plain: '', traced: '' });
    const one = { requests: 1, connections: 1, estimated: true };
    expect(await count(() => runGh(['pr', 'list'], { caller: 'merge' }))).toEqual(one);
    expect(await count(() => runGh(['pr', 'list'], { caller: 'merge', exec: async () => ({ stdout: '' }) }))).toEqual(one);
  });

  it('is 0 for a gh that failed before it asked GitHub, and 1 for an answer without a trace', async () => {
    const fail = (stderr: string) => count(() => runGh(['pr', 'list'], {
      caller: 'merge', exec: async () => { throw Object.assign(new Error('Command failed'), { code: 1, stderr }); },
    }).catch(() => undefined));
    expect(await fail('no git remotes found')).toEqual({ requests: 0, connections: 0, estimated: false });
    expect(await fail('gh: Not Found (HTTP 404)')).toEqual({ requests: 1, connections: 1, estimated: true });
  });
});

describe('a gh that fails', () => {
  it.each(Object.keys(FAILURES))('gives for %s the error it gives without the trace', async (name) => {
    const { args, plain, traced } = FAILURES[name]!;
    const failure = async () => {
      resetBreakersForTests();
      const error = await runGh(args, { caller: 'merge' }).then(() => null, (thrown: unknown) => thrown) as Error;
      const own = (error instanceof GitHubRateLimitedError ? error.cause : error) as Error & { stderr: string };
      await flushLedgerWrites();
      const { outcome, cost, estimated, family } = readLedgerWindow(Date.now()).at(-1)!;
      return {
        kind: error.constructor.name, stderr: own.stderr, message: own.message, stackHead: own.stack!.split('\n    at ')[0],
        answered: isServerAnswer(own), noConnection: isConnectionFailure(own), ledger: { outcome, cost, estimated, family },
      };
    };

    await installGh({ plain, traced: plain, exit: 1 });
    const expected = await failure();
    expect(expected.stderr).toBe(plain);
    await installGh({ plain, traced, exit: 1 });
    let actual: unknown;
    const tally = await count(async () => { actual = await failure(); });

    expect(actual).toEqual(expected);
    expect(tally).toEqual({ requests: 1, connections: 1, estimated: false });
  });
});

describe('a GH_DEBUG of the user', () => {
  it('stays, and so does its output', async () => {
    const { args, plain, traced } = FAILURES['a 404']!;
    await installGh({ plain, traced, exit: 1 });
    vi.stubEnv('GH_DEBUG', '1');
    const tally = await count(async () => {
      await expect(runGh(args, { caller: 'merge' })).rejects.toMatchObject({ stderr: traced });
    });
    expect(tally).toEqual({ requests: 1, connections: 1, estimated: false });

    vi.stubEnv('GH_DEBUG', 'api');
    await expect(runGh(args, { caller: 'merge' })).rejects.toMatchObject({ stderr: plain });
  });
});

describe('readGhTrace', () => {
  it('counts only requests to GitHub and leaves other lines that begin alike', () => {
    const stderr = '* Request to https://example.com/x\n* Request to https://api.github.com.example/x\n* a note\n[main] ok\n';
    expect(readGhTrace(stderr)).toEqual({ requests: 0, rest: '* a note\n[main] ok\n' });
  });
});
