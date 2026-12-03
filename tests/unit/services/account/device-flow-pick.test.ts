/** PAN-5800: a bot sign-in that names no machine (pick_machine=1) picks the machine after GitHub. */
import { describe, expect, it } from 'vitest';
import type { DirectoryMachine, DirectoryView } from '../../../../services/account/src/directory-view.ts';
import type { Env } from '../../../../services/account/src/env.ts';
import type { GitHubIdentity } from '../../../../services/account/src/github.ts';
import { githubMock } from './helpers/github-mock.ts';
import { call, dbOf, form, makeDeps, makeEnv, TEST_BASE_URL, TEST_OWNER_GITHUB_ID, type TestDeps } from './helpers/harness.ts';

const ENV_ID = '11111111-2222-4333-8444-555555555555';
const OWNER: GitHubIdentity = { githubId: TEST_OWNER_GITHUB_ID, login: 'owner' };
const CLI_IP = '192.0.2.50';

interface CodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

function machine(environmentId: string, label: string, online = true): DirectoryMachine {
  return { environmentId, label, online, lastSeenAt: '2026-12-01T00:00:00.000Z', serverVersion: '0.80.0', deviceId: `d-${environmentId}` };
}

function viewOf(machines: DirectoryMachine[]): DirectoryView {
  return { machines, relay: { month: '2026-12', bytesUsed: 0, capBytes: 50_000_000_000, stopped: false } };
}

/** A fake DIRECTORY namespace whose stub answers every fetch with `view` as JSON (D-14: local, like directory-view.test.ts). */
function fakeDirectory(view: DirectoryView): DurableObjectNamespace {
  return {
    idFromName(name: string) {
      return { name } as unknown as DurableObjectId;
    },
    get() {
      return {
        async fetch() {
          return Response.json(view);
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
}

function setup(opts: { view?: DirectoryView | null; identity?: GitHubIdentity } = {}) {
  const env = makeEnv(opts.view ? { DIRECTORY: fakeDirectory(opts.view) } : {});
  const deps = makeDeps({ now: Date.UTC(2026, 11, 2, 12), fetch: githubMock({ identity: opts.identity ?? OWNER }).fetch });
  return { env, deps };
}

async function issue(env: Env, deps: TestDeps, extra: Record<string, string> = {}): Promise<CodeResponse> {
  const res = await call('POST', '/oauth/device/code', { env, deps, ip: CLI_IP, ...form({ platform: 'linux-x64', environment_id: ENV_ID, ...extra }) });
  expect(res.status).toBe(200);
  return (await res.json()) as CodeResponse;
}

async function storedPick(env: Env): Promise<number | null> {
  return dbOf(env).prepare('SELECT pick_machine FROM device_grants').first<number>('pick_machine');
}

describe('POST /oauth/device/code stores pick_machine (PAN-5800 FR-2)', () => {
  it('pick_machine=1 stores 1 and the response keeps the six RFC keys', async () => {
    const { env, deps } = setup();
    const code = await issue(env, deps, { pick_machine: '1' });
    expect(await storedPick(env)).toBe(1);
    expect(Object.keys(code).sort()).toEqual(['device_code', 'expires_in', 'interval', 'user_code', 'verification_uri', 'verification_uri_complete']);
  });

  it.each([
    ['true', { pick_machine: 'true' }],
    ['0', { pick_machine: '0' }],
    ['absent', {}],
  ])('pick_machine %s stores 0 and the response keeps the six RFC keys', async (_name, extra) => {
    const { env, deps } = setup();
    const code = await issue(env, deps, extra);
    expect(await storedPick(env)).toBe(0);
    expect(Object.keys(code).sort()).toEqual(['device_code', 'expires_in', 'interval', 'user_code', 'verification_uri', 'verification_uri_complete']);
  });
});
