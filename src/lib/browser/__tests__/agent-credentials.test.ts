import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { credentialsOriginOf, setAgentCredentials, takeAgentCredentials } from '../agent-credentials.js';
import { emulate, endEnvironment, environmentOf } from '../agent-environment.js';
import { requestAuth } from '../document-fetch.js';
import type { ServerTab } from '../host-types.js';
import { agentCaller, observeHarness } from './agent-observe-fakes.js';

// PAN-6043 WI-7: agent credentials answer one origin's server challenge once per navigation.

const PASSWORD = 'hunter2-very-secret';

function authTab(navigationGeneration = 1) {
  const sent: Array<{ method: string; params: unknown }> = [];
  const tab = {
    cdp: { send: async (method: string, params: unknown) => void sent.push({ method, params }) },
    closing: false,
    dialog: null,
    viewerSet: new Set(),
    authWaiters: new Set(),
    navigationGeneration,
  } as unknown as ServerTab & { dialog: unknown; navigationGeneration: number };
  return { tab, sent };
}

const serverChallenge = (origin = 'https://a.test', source = 'Server') => ({ source, origin, realm: 'staging' });

describe('requestAuth with agent credentials', () => {
  it('answers a matching challenge with ProvideCredentials and shows no dialog', () => {
    const { tab, sent } = authTab();
    setAgentCredentials(tab, { username: 'u', password: PASSWORD, origin: 'https://a.test', owner: 'agent-pan-1' });
    requestAuth(tab, 'req-1', serverChallenge());
    expect(sent).toEqual([
      { method: 'Fetch.continueWithAuth', params: { requestId: 'req-1', authChallengeResponse: { response: 'ProvideCredentials', username: 'u', password: PASSWORD } } },
    ]);
    expect(tab.dialog).toBeNull();
  });

  it('shows the dialog for a second challenge in the same navigation, and answers again after a navigation', () => {
    const { tab, sent } = authTab();
    setAgentCredentials(tab, { username: 'u', password: PASSWORD, origin: 'https://a.test', owner: 'agent-pan-1' });
    requestAuth(tab, 'req-1', serverChallenge());
    requestAuth(tab, 'req-2', serverChallenge());
    expect(sent).toHaveLength(1);
    expect(tab.dialog).toMatchObject({ type: 'auth', origin: 'https://a.test' });
    tab.dialog = null;
    tab.navigationGeneration += 1;
    expect(takeAgentCredentials(tab, serverChallenge())).toEqual({ username: 'u', password: PASSWORD });
  });

  it('shows the dialog for another origin and for a proxy', () => {
    for (const challenge of [serverChallenge('https://b.test'), serverChallenge('https://a.test', 'Proxy')]) {
      const { tab, sent } = authTab();
      setAgentCredentials(tab, { username: 'u', password: PASSWORD, origin: 'https://a.test', owner: 'agent-pan-1' });
      requestAuth(tab, 'req-1', challenge);
      expect(sent).toEqual([]);
      expect(tab.dialog).toMatchObject({ type: 'auth' });
    }
  });
});

describe('emulate credentials', () => {
  let root: string;
  let workspace: string;
  let secrets: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'pan-6043-cred-'));
    workspace = path.join(root, 'workspace');
    secrets = path.join(root, 'agent', 'secrets');
    await mkdir(workspace);
    await mkdir(secrets, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  const harness = () => {
    const h = observeHarness({ tab: { cdp: { send: async () => ({}) }, navigationGeneration: 1 } });
    const rt = { ...h.rt, secretDir: () => secrets };
    return { ...h, rt };
  };

  it('reads a passwordFile in the secret folder without its trailing newline and reports only the origin', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    const h = harness();
    await writeFile(path.join(secrets, 'SITE_PASSWORD'), `${PASSWORD}\n`);
    const answer = await emulate(h.rt, agentCaller('agent-pan-1', [workspace]), {
      credentials: { username: 'u', passwordFile: path.join(secrets, 'SITE_PASSWORD') },
    });
    expect(answer.environment.credentials).toEqual({ origin: 'https://example.com' });
    expect(credentialsOriginOf(h.tab)).toEqual({ origin: 'https://example.com' });
    expect(takeAgentCredentials(h.tab as ServerTab & { navigationGeneration: number }, serverChallenge('https://example.com'))).toEqual({
      username: 'u',
      password: PASSWORD,
    });
    expect(JSON.stringify(answer)).not.toContain(PASSWORD);
    expect(JSON.stringify(environmentOf(h.tab))).not.toContain(PASSWORD);
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(PASSWORD);
  });

  it('refuses a passwordFile outside the roots and the secret folder', async () => {
    const h = harness();
    const outside = path.join(root, 'outside.txt');
    await writeFile(outside, PASSWORD);
    await expect(emulate(h.rt, agentCaller('agent-pan-1', [workspace]), { credentials: { username: 'u', passwordFile: outside } })).rejects.toMatchObject({
      code: 'browser_secret_path_denied',
    });
    expect(credentialsOriginOf(h.tab)).toBeNull();
  });

  it('accepts a passwordFile in the workspace, and null or reset clears the credentials', async () => {
    const h = harness();
    await writeFile(path.join(workspace, 'pw'), PASSWORD);
    const caller = agentCaller('agent-pan-1', [workspace]);
    await emulate(h.rt, caller, { credentials: { username: 'u', passwordFile: path.join(workspace, 'pw'), origin: 'https://a.test/path' } });
    expect(credentialsOriginOf(h.tab)).toEqual({ origin: 'https://a.test' });
    await emulate(h.rt, caller, { credentials: null });
    expect(credentialsOriginOf(h.tab)).toBeNull();
    await emulate(h.rt, caller, { credentials: { username: 'u', password: PASSWORD } });
    await emulate(h.rt, caller, { reset: true });
    expect(credentialsOriginOf(h.tab)).toBeNull();
    await emulate(h.rt, caller, { credentials: { username: 'u', password: PASSWORD } });
    await endEnvironment(h.tab);
    expect(credentialsOriginOf(h.tab)).toBeNull();
  });
});
