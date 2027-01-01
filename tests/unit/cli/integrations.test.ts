/**
 * PAN-6528: `pan integrations` against fake deps that record each dashboard call.
 */
import { describe, expect, it, vi } from 'vitest';
import { howToAskText } from '../../../packages/contracts/src/chat-how-to-ask.js';

vi.mock('../../../src/cli/commands/dashboard-call.js', () => ({
  callDashboard: vi.fn(),
  errorText: vi.fn(),
  isDashboardUnreachable: (error: unknown) => error instanceof Error && error.message === 'unreachable',
}));

const { INTEGRATIONS_NOT_RUNNING, runIntegrationsAllow, runIntegrationsConnectConversation, runIntegrationsConnections, runIntegrationsDisallow, runIntegrationsDisconnectConversation, runIntegrationsInstall, runIntegrationsList, runIntegrationsSendAnswer, runIntegrationsSpaceDefaults, runIntegrationsUninstall } = await import(
  '../../../src/cli/commands/integrations.js'
);
type IntegrationsDeps = import('../../../src/cli/commands/integrations.js').IntegrationsDeps;
type InstallRow = import('../../../src/cli/commands/integrations.js').InstallRow;

const INSTALL_URL = 'https://overdeck.ai/i/linear/install?state=acct.nonce-secret';

function install(overrides: Partial<InstallRow> = {}): InstallRow {
  return {
    provider: 'linear',
    workspaceId: 'ws-acme',
    workspaceName: 'Acme',
    environmentId: 'env-this',
    status: 'active',
    installedAt: 1_700_000_000_000,
    installer: { id: 'u-iris', name: 'Iris Installer' },
    allowlist: [
      { id: 'u-ann', name: 'Ann Lee' },
      { id: 'u-bob', name: 'Bob Stone' },
    ],
    target: { thisMachine: true, label: 'desk' },
    ...overrides,
  };
}

function requestRow(deliveryId: string, actorId: string) {
  return { at: 1_700_000_000_000, deliveryId, provider: 'linear', installationId: 'ws-acme', action: 'created', disposition: 'dashboard', actorId, subject: { tracker: 'linear', ref: `ENG-${deliveryId}`, url: null } };
}

const post = (provider: 'slack' | 'google-chat'): string => `Post this for the others:\n${howToAskText(provider)}`;

interface Answer {
  readonly status: number;
  readonly json: unknown;
}

function fakeDeps(answer: (method: string, path: string, body?: unknown) => Answer | Error) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps: IntegrationsDeps = {
    call: async (method, path, body) => {
      calls.push({ method, path, ...(body === undefined ? {} : { body }) });
      const result = answer(method, path, body);
      if (result instanceof Error) throw result;
      return result;
    },
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    now: () => 1_700_000_000_000,
  };
  return { deps, calls, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
}

function listAnswer(overrides: Record<string, unknown> = {}): Answer {
  return {
    status: 200,
    json: {
      directory: { signedIn: true, state: 'online' },
      environmentId: 'env-this',
      installs: [install()],
      installsError: null,
      requests: [requestRow('1', 'u-ann')],
      delegation: { linear: false },
      ...overrides,
    },
  };
}

describe('pan integrations list (PAN-6528 WI-10)', () => {
  it('asks for a fresh list and prints the install and its allowlist', async () => {
    const h = fakeDeps(() => listAnswer());

    const code = await runIntegrationsList({}, h.deps);

    expect(code).toBe(0);
    expect(h.calls).toEqual([{ method: 'GET', path: '/api/anywhere/integrations?fresh=1' }]);
    expect(h.stdout()).toContain('Acme (ws-acme) · Active · events go to this machine');
    expect(h.stdout()).toContain('Iris Installer (u-iris), always allowed');
    expect(h.stdout()).toContain('Ann Lee (u-ann), Bob Stone (u-bob)');
    expect(h.stdout()).toContain('by Ann Lee: recorded; delegation is off, so nothing ran');
    expect(h.stdout()).toContain('Delegation is off on this machine.');
    expect(h.stderr()).toBe('');
  });

  it('prints that a recorded Jira request ran nothing, and keeps the Linear text (PAN-6508)', async () => {
    const jira = { ...requestRow('3', 'acc-dana'), provider: 'jira', action: 'start', subject: { tracker: 'jira', ref: 'ACME-12', url: null } };
    const h = fakeDeps(() => listAnswer({ requests: [jira, requestRow('1', 'u-ann')] }));

    expect(await runIntegrationsList({}, h.deps)).toBe(0);
    expect(h.stdout()).toContain('start ACME-12 by acc-dana: recorded; nothing ran. Open the issue in the dashboard');
    expect(h.stdout()).toContain('by Ann Lee: recorded; delegation is off, so nothing ran');
  });

  it('names the target machine of an install that sends events elsewhere', async () => {
    const h = fakeDeps(() => listAnswer({ installs: [install({ status: 'reconnect', target: { thisMachine: false, label: 'laptop' } })] }));

    expect(await runIntegrationsList({}, h.deps)).toBe(0);
    expect(h.stdout()).toContain('Needs reconnect');
    expect(h.stdout()).toContain('events go to laptop');
    // A directory older than PAN-7697 names no day.
    expect(h.stdout()).not.toContain('overdeck.ai deletes');
  });

  it('says on which day a connection that needs a new sign-in is deleted (PAN-7697)', async () => {
    const waiting = { status: 'reconnect' as const, deletesAt: Date.UTC(2027, 0, 31, 12) };
    const jira = install({ ...waiting, provider: 'jira', workspaceId: 'ab'.repeat(32), workspaceName: 'https://acme.atlassian.net', allowlist: [] });
    const h = fakeDeps(() => listAnswer({ installs: [install(waiting), jira, install({ workspaceName: 'Works' })] }));
    expect(await runIntegrationsList({}, h.deps)).toBe(0);
    expect(h.stdout().split('\n').filter((line) => line.includes('overdeck.ai deletes'))).toEqual([
      '  Reconnect by Jan 31, 2027. After that, overdeck.ai deletes this installation and its allowlist.',
      '  Reconnect by Jan 31, 2027. After that, overdeck.ai deletes this sign-in.',
    ]);
    const json = fakeDeps(() => listAnswer({ installs: [install(waiting)] }));
    await runIntegrationsList({ json: true }, json.deps);
    expect(JSON.parse(json.stdout()).installs[0].deletesAt).toBe(waiting.deletesAt);
  });

  it('prints a Jira sign-in without events, an allowlist or Linear advice (PAN-6924)', async () => {
    const jira = install({ provider: 'jira', workspaceId: 'ab'.repeat(32), workspaceName: 'https://acme.atlassian.net', status: 'reconnect', installer: { id: 'hash', name: 'Jira user' }, allowlist: [], target: { thisMachine: false, label: 'laptop' } });
    const h = fakeDeps(() => listAnswer({ installs: [jira, install()] }));
    expect(await runIntegrationsList({}, h.deps)).toBe(0);
    const text = h.stdout().split('Acme (ws-acme)')[0]!;
    expect(text).toContain('https://acme.atlassian.net · Needs reconnect · Jira sign-in on laptop');
    expect(text).toContain('Settings → Tracker Keys');
    expect(text).not.toMatch(/events go|Allowed|pan integrations install/);
    expect(h.stdout()).toContain('Installer: Iris Installer');

    const only = fakeDeps(() => listAnswer({ installs: [jira] }));
    await runIntegrationsList({}, only.deps);
    expect(only.stdout()).toContain('No Linear installation.');
  });

  it('names this machine\'s Jira sign-in from jiraPerson (PAN-6978)', async () => {
    const jira = install({
      provider: 'jira', workspaceId: 'ab'.repeat(32), workspaceName: 'https://acme.atlassian.net',
      installer: { id: 'hash', name: 'Jira user' }, allowlist: [], target: { thisMachine: true, label: null }, jiraPerson: 'Jo Jira',
    });
    const h = fakeDeps(() => listAnswer({ installs: [jira] }));
    expect(await runIntegrationsList({}, h.deps)).toBe(0);
    expect(h.stdout()).toContain('https://acme.atlassian.net · Active · Jira sign-in of Jo Jira on this machine');
  });

  it('prints the requests and the installs error and exits 1 when the installs cannot be read', async () => {
    const h = fakeDeps(() =>
      listAnswer({
        installs: null,
        installsError: { code: 'offline', message: 'Sign in with pan account login and wait for the overdeck.ai directory to connect' },
        requests: [requestRow('1', 'u-ann'), requestRow('2', 'u-bob')],
      }),
    );

    const code = await runIntegrationsList({}, h.deps);

    expect(code).toBe(1);
    expect(h.stdout()).toContain('ENG-1 by u-ann');
    expect(h.stdout()).toContain('ENG-2 by u-bob');
    expect(h.stderr()).toContain('Sign in with pan account login and wait for the overdeck.ai directory to connect');
  });

  it('prints the empty-account hint', async () => {
    const h = fakeDeps(() => listAnswer({ installs: [], requests: [] }));
    expect(await runIntegrationsList({}, h.deps)).toBe(0);
    expect(h.stdout()).toContain('No Linear installation. Run pan integrations install.');
  });

  it('prints the answer as JSON with --json', async () => {
    const h = fakeDeps(() => listAnswer());
    expect(await runIntegrationsList({ json: true }, h.deps)).toBe(0);
    expect(JSON.parse(h.stdout()).installs[0].workspaceId).toBe('ws-acme');
  });
});

describe('pan integrations install (PAN-6528 WI-10)', () => {
  it('posts the linear provider and prints the URL once on its own line, nothing on stderr', async () => {
    const h = fakeDeps(() => ({ status: 200, json: { url: INSTALL_URL, expiresAt: 1_700_000_900_000 } }));

    const code = await runIntegrationsInstall({}, h.deps);

    expect(code).toBe(0);
    expect(h.calls).toEqual([{ method: 'POST', path: '/api/anywhere/integrations/install', body: { provider: 'linear' } }]);
    const lines = h.stdout().split('\n');
    expect(lines.filter((line) => line === INSTALL_URL)).toHaveLength(1);
    expect(h.stdout().split(INSTALL_URL)).toHaveLength(2);
    expect(lines[0]).toMatch(/^Open this link in a browser to install Overdeck in Linear\. It works once and expires at .+:$/);
    expect(h.stderr()).toBe('');
  });

  it('prints the error of a 503 answer and exits 1, for install and list', async () => {
    const h = fakeDeps(() => ({ status: 503, json: { error: 'Sign in with pan account login', code: 'offline' } }));

    expect(await runIntegrationsInstall({}, h.deps)).toBe(1);
    expect(await runIntegrationsList({}, h.deps)).toBe(1);
    expect(h.stderr()).toBe('Sign in with pan account login\nSign in with pan account login');
    expect(h.stdout()).toBe('');
  });

  it('says how to start the dashboard when it is not running', async () => {
    const h = fakeDeps(() => new Error('unreachable'));

    expect(await runIntegrationsInstall({}, h.deps)).toBe(1);
    expect(h.stderr()).toBe(INTEGRATIONS_NOT_RUNNING);
    expect(INTEGRATIONS_NOT_RUNNING).toBe('Dashboard is not running. Start it with pan up.');
  });
});

describe('pan integrations allow, disallow and uninstall (PAN-6528 WI-11)', () => {
  const MEMBERS_PATH = '/api/anywhere/integrations/linear/ws-acme/members';
  const ALLOWLIST_PATH = '/api/anywhere/integrations/linear/ws-acme/allowlist';
  const MEMBERS = {
    members: [
      { id: 'u-ann2', name: 'Ann Lee', displayName: 'annlee' },
      { id: 'u-sam1', name: 'Sam', displayName: 'sam.one' },
      { id: 'u-sam2', name: 'Sam', displayName: 'sam.two' },
      { id: 'u-kit', name: 'Kit Moss', displayName: 'kit' },
    ],
    truncated: false,
  };

  function routes(overrides: { members?: Answer; installs?: InstallRow[] } = {}) {
    return fakeDeps((method, path) => {
      if (method === 'GET' && path === '/api/anywhere/integrations?fresh=1') return listAnswer({ installs: overrides.installs ?? [install()] });
      if (method === 'GET' && path.endsWith('/members')) return overrides.members ?? { status: 200, json: MEMBERS };
      if (method === 'POST' || method === 'DELETE') return { status: 200, json: { installs: [] } };
      return { status: 404, json: { error: 'unexpected' } };
    });
  }

  function writes(h: ReturnType<typeof routes>) {
    return h.calls.filter((call) => call.method !== 'GET');
  }

  it('allows a member by exact name, sending their id and name', async () => {
    const h = routes();

    const code = await runIntegrationsAllow('Ann Lee', {}, h.deps);

    expect(code).toBe(0);
    expect(h.calls.map((call) => call.path)).toEqual(['/api/anywhere/integrations?fresh=1', MEMBERS_PATH, ALLOWLIST_PATH]);
    expect(writes(h)[0]?.body).toEqual({ add: [{ id: 'u-ann2', name: 'Ann Lee' }], remove: [] });
    expect(h.stdout()).toBe('Allowed Ann Lee (u-ann2) in Acme.');
  });

  it('allows by id and by display name too', async () => {
    const byId = routes();
    expect(await runIntegrationsAllow('u-kit', {}, byId.deps)).toBe(0);
    expect(writes(byId)[0]?.body).toEqual({ add: [{ id: 'u-kit', name: 'Kit Moss' }], remove: [] });
    const byDisplay = routes();
    expect(await runIntegrationsAllow('sam.two', {}, byDisplay.deps)).toBe(0);
    expect(writes(byDisplay)[0]?.body).toEqual({ add: [{ id: 'u-sam2', name: 'Sam' }], remove: [] });
  });

  it('exits 1 listing both ids when two members share the name, and sends no POST', async () => {
    const h = routes();

    expect(await runIntegrationsAllow('Sam', {}, h.deps)).toBe(1);
    expect(h.stderr()).toContain('u-sam1');
    expect(h.stderr()).toContain('u-sam2');
    expect(writes(h)).toHaveLength(0);
  });

  it('prints the --name hint when the members route answers 409', async () => {
    const h = routes({ members: { status: 409, json: { error: 'Only laptop can read the Linear member list', code: 'not_target_machine' } } });

    expect(await runIntegrationsAllow('Ann Lee', {}, h.deps)).toBe(1);
    expect(h.stderr()).toContain('Only laptop can read the Linear member list');
    expect(h.stderr()).toContain('Pass the Linear user id with --name <display name> to add without the member list.');
    expect(writes(h)).toHaveLength(0);
  });

  it('with --name sends no members request and posts the id and name', async () => {
    const h = routes();

    expect(await runIntegrationsAllow('u-new', { name: 'Ann' }, h.deps)).toBe(0);
    expect(h.calls.some((call) => call.path === MEMBERS_PATH)).toBe(false);
    expect(writes(h)[0]?.body).toEqual({ add: [{ id: 'u-new', name: 'Ann' }], remove: [] });
    const bad = routes();
    expect(await runIntegrationsAllow('not an id', { name: 'Ann' }, bad.deps)).toBe(1);
    expect(bad.calls).toHaveLength(0);
  });

  it('disallows an allowlisted user by name and refuses the installer', async () => {
    const h = routes();
    expect(await runIntegrationsDisallow('Bob Stone', {}, h.deps)).toBe(0);
    expect(writes(h)[0]?.body).toEqual({ add: [], remove: ['u-bob'] });
    expect(h.stdout()).toBe('Removed Bob Stone (u-bob) from Acme.');

    const installer = routes();
    expect(await runIntegrationsDisallow('u-iris', {}, installer.deps)).toBe(1);
    expect(installer.stderr()).toBe('The installer is always allowed and cannot be removed.');
    expect(writes(installer)).toHaveLength(0);
  });

  it('refuses uninstall without --yes and sends nothing; with --yes sends one DELETE', async () => {
    const h = routes();
    expect(await runIntegrationsUninstall({}, h.deps)).toBe(1);
    expect(h.stderr()).toContain('Run again with --yes.');
    expect(h.calls).toHaveLength(0);

    const yes = routes();
    expect(await runIntegrationsUninstall({ yes: true }, yes.deps)).toBe(0);
    expect(writes(yes)).toEqual([{ method: 'DELETE', path: '/api/anywhere/integrations/linear/ws-acme' }]);
    expect(yes.stdout()).toBe('Uninstalled Overdeck from Acme.');
  });

  it('exits 1 and lists the installs for two installs without --workspace or a --workspace that matches nothing', async () => {
    const two = [install(), install({ workspaceId: 'ws-beta', workspaceName: 'Beta' })];
    const h = routes({ installs: two });
    expect(await runIntegrationsUninstall({ yes: true }, h.deps)).toBe(1);
    expect(h.stderr()).toContain('Acme (ws-acme)');
    expect(h.stderr()).toContain('Beta (ws-beta)');
    expect(writes(h)).toHaveLength(0);

    const none = routes({ installs: two });
    expect(await runIntegrationsDisallow('Ann Lee', { workspace: 'Gamma' }, none.deps)).toBe(1);
    expect(none.stderr()).toContain('No Linear installation matches Gamma.');
    expect(none.stderr()).toContain('Beta (ws-beta)');
    expect(writes(none)).toHaveLength(0);

    const byName = routes({ installs: two });
    expect(await runIntegrationsUninstall({ yes: true, workspace: 'Beta' }, byName.deps)).toBe(0);
    expect(writes(byName)).toEqual([{ method: 'DELETE', path: '/api/anywhere/integrations/linear/ws-beta' }]);
  });
});

describe('pan integrations with Slack (PAN-6603 WI-4)', () => {
  const SLACK = install({ provider: 'slack', workspaceId: 'T0ACME', installer: { id: 'U0IRIS', name: 'Iris' }, allowlist: [{ id: 'U0ANN', name: 'Ann Lee' }] });
  const SLACK_PATH = '/api/anywhere/integrations/slack/T0ACME';
  const UNKNOWN = 'Unknown provider teams. Use linear, slack or google-chat.';

  function routes(installs: InstallRow[], members: Answer = { status: 200, json: { members: [{ id: 'U0KIT', name: 'Kit', displayName: 'Kit Moss' }], truncated: false } }) {
    return fakeDeps((method, path) => {
      if (method === 'GET' && path.endsWith('?fresh=1')) return listAnswer({ installs });
      if (method === 'GET' && path.endsWith('/members')) return members;
      return { status: 200, json: { installs: [] } };
    });
  }
  const writes = (h: ReturnType<typeof routes>) => h.calls.filter((call) => call.method !== 'GET');

  it('install --provider slack prints the link once and that Slack requests are on', async () => {
    const url = 'https://overdeck.ai/i/slack/install?state=acct.nonce';
    const h = fakeDeps(() => ({ status: 200, json: { url, expiresAt: 1_700_000_900_000 } }));
    expect(await runIntegrationsInstall({ provider: 'slack' }, h.deps)).toBe(0);
    expect(h.calls).toEqual([{ method: 'POST', path: '/api/anywhere/integrations/install', body: { provider: 'slack' } }]);
    const lines = h.stdout().split('\n');
    expect(lines[0]).toMatch(/^Open this link in a browser to install Overdeck in Slack\. It works once and expires at .+:$/);
    expect(lines.slice(1)).toEqual([url, 'This also turned on Slack requests on this machine: people on the allowlist can start agents here.']);
  });

  it('says nothing about Slack requests when the install did not start', async () => {
    const h = fakeDeps(() => ({ status: 503, json: { error: 'overdeck.ai does not offer the Slack app yet' } }));
    expect(await runIntegrationsInstall({ provider: 'slack' }, h.deps)).toBe(1);
    expect(h.stderr()).toBe('overdeck.ai does not offer the Slack app yet');
    expect(h.stdout()).toBe('');
  });

  it('refuses an unknown provider in every verb and sends nothing', async () => {
    const provider = 'teams';
    const verbs: Array<(deps: IntegrationsDeps) => Promise<number>> = [
      (deps) => runIntegrationsInstall({ provider }, deps),
      (deps) => runIntegrationsAllow('U0KIT', { provider, name: 'Kit' }, deps),
      (deps) => runIntegrationsDisallow('U0ANN', { provider }, deps),
      (deps) => runIntegrationsUninstall({ provider, yes: true }, deps),
    ];
    for (const verb of verbs) {
      const h = routes([SLACK]);
      expect(await verb(h.deps)).toBe(1);
      expect(h.stderr()).toBe(UNKNOWN);
      expect(h.calls).toEqual([]);
    }
  });

  it('allow, disallow and uninstall use the only install, which is Slack', async () => {
    const allow = routes([SLACK]);
    expect(await runIntegrationsAllow('Kit Moss', {}, allow.deps)).toBe(0);
    expect(writes(allow)).toEqual([{ method: 'POST', path: `${SLACK_PATH}/allowlist`, body: { add: [{ id: 'U0KIT', name: 'Kit' }], remove: [] } }]);
    expect(allow.stdout()).toMatch(/^Allowed Kit \(U0KIT\) in Acme\.\n/);
    expect(allow.stdout().endsWith(post('slack'))).toBe(true);
    const json = routes([SLACK]);
    expect(await runIntegrationsAllow('Kit Moss', { json: true }, json.deps)).toBe(0);
    expect(() => JSON.parse(json.stdout())).not.toThrow();

    const disallow = routes([SLACK]);
    expect(await runIntegrationsDisallow('Ann Lee', {}, disallow.deps)).toBe(0);
    expect(writes(disallow)).toEqual([{ method: 'POST', path: `${SLACK_PATH}/allowlist`, body: { add: [], remove: ['U0ANN'] } }]);

    const uninstall = routes([SLACK]);
    expect(await runIntegrationsUninstall({ yes: true }, uninstall.deps)).toBe(0);
    expect(writes(uninstall)).toEqual([{ method: 'DELETE', path: SLACK_PATH }]);
  });

  it('never guesses between a Linear and a Slack install with one name', async () => {
    for (const workspace of [undefined, 'Acme']) {
      const h = routes([install(), SLACK]);
      expect(await runIntegrationsUninstall({ yes: true, workspace }, h.deps)).toBe(1);
      expect(h.stderr()).toBe('Several Linear or Slack installations; pick one with --workspace <id-or-name> or --provider <linear or slack>:\n  Linear · Acme (ws-acme)\n  Slack · Acme (T0ACME)');
      expect(writes(h)).toEqual([]);
    }
    for (const options of [{ provider: 'slack' }, { workspace: 'T0ACME' }, { provider: 'slack', workspace: 'Acme' }]) {
      const h = routes([install(), SLACK]);
      expect(await runIntegrationsUninstall({ yes: true, ...options }, h.deps)).toBe(0);
      expect(writes(h)).toEqual([{ method: 'DELETE', path: SLACK_PATH }]);
    }
  });

  it('names the provider when nothing matches', async () => {
    const none = routes([install()]);
    expect(await runIntegrationsDisallow('Ann Lee', { provider: 'slack' }, none.deps)).toBe(1);
    expect(none.stderr()).toBe('No Slack installation. Run pan integrations install --provider slack.');

    const other = routes([install(), SLACK]);
    expect(await runIntegrationsDisallow('Ann Lee', { workspace: 'Gamma' }, other.deps)).toBe(1);
    expect(other.stderr()).toBe('No Linear or Slack installation matches Gamma. The installations are:\n  Linear · Acme (ws-acme)\n  Slack · Acme (T0ACME)');
  });

  it('names Slack in the --name hint, the bad id message and the uninstall warning', async () => {
    const elsewhere = routes([SLACK], { status: 409, json: { error: 'Only laptop can read the Slack member list' } });
    expect(await runIntegrationsAllow('Kit', {}, elsewhere.deps)).toBe(1);
    expect(elsewhere.stderr()).toBe('Only laptop can read the Slack member list\nPass the Slack user id with --name <display name> to add without the member list.');

    const bad = routes([SLACK]);
    expect(await runIntegrationsAllow('not an id', { name: 'Kit', provider: 'slack' }, bad.deps)).toBe(1);
    expect(bad.stderr()).toContain('pass the Slack user id');
    expect(await runIntegrationsUninstall({ provider: 'slack' }, bad.deps)).toBe(1);
    expect(bad.stderr()).toContain("Uninstall revokes Overdeck's Slack access");
    expect(bad.calls).toEqual([]);
  });

  it('list names the provider of each install, the Slack line and how to reconnect Slack', async () => {
    const both = fakeDeps(() => listAnswer({ installs: [install(), { ...SLACK, status: 'reconnect' }], delegation: { linear: false, slack: true } }));
    expect(await runIntegrationsList({}, both.deps)).toBe(0);
    expect(both.stdout()).toContain('Linear · Acme (ws-acme) · Active · events go to this machine');
    expect(both.stdout()).toContain('Slack · Acme (T0ACME) · Needs reconnect (run pan integrations install --provider slack on the machine that should receive events) · events go to this machine');
    expect(both.stdout()).toContain('Delegation is off on this machine.');
    expect(both.stdout()).toContain('Slack requests run on this machine.');

    const only = fakeDeps(() => listAnswer({ installs: [SLACK], requests: [], delegation: { linear: false, slack: false } }));
    await runIntegrationsList({}, only.deps);
    expect(only.stdout()).toContain('Slack requests are off on this machine: they are recorded and nothing runs.');
    expect(only.stdout()).not.toMatch(/Delegation is|No Linear/);

    const elsewhere = fakeDeps(() => listAnswer({ installs: [{ ...SLACK, target: { thisMachine: false, label: 'laptop' } }], requests: [] }));
    await runIntegrationsList({}, elsewhere.deps);
    expect(elsewhere.stdout()).not.toContain('Slack requests');
  });

  it('list points an account with no install to both commands', async () => {
    const h = fakeDeps(() => listAnswer({ installs: [], requests: [] }));
    await runIntegrationsList({}, h.deps);
    expect(h.stdout().split('\n').slice(0, 2)).toEqual(['No Linear installation. Run pan integrations install.', 'For Slack: pan integrations install --provider slack.']);
  });
});

describe('pan integrations with Google Chat (PAN-7720 WI-5)', () => {
  const ADA = install({ provider: 'google-chat', workspaceId: '1001', workspaceName: 'Ada Lovelace', installer: { id: '1001', name: 'Ada Lovelace' }, allowlist: [{ id: '1002', name: 'Bo' }] });
  const PATH = '/api/anywhere/integrations/google-chat/1001';
  const SPACES = {
    spaces: [{ id: 'AAAA', name: 'Team' }, { id: 'BBBB', name: 'Web' }, { id: 'CCCC', name: 'Web' }, { id: 'EEEE', name: null }],
    truncated: false,
    spaceProjects: { AAAA: 'site', DDDD: 'gone' },
    projects: [{ key: 'site', name: 'Site' }],
  };

  function routes(installs: InstallRow[], answers: { members?: Answer; spaces?: Answer; write?: Answer } = {}) {
    return fakeDeps((method, path) => {
      if (method !== 'GET') return answers.write ?? { status: 200, json: { installs: [], spaceProjects: {} } };
      if (path.endsWith('?fresh=1')) return listAnswer({ installs });
      if (path === `${PATH}/members`) return answers.members ?? { status: 200, json: { members: [{ id: '1002', name: 'Bo', displayName: 'Bo' }], truncated: false } };
      return path === `${PATH}/spaces` ? (answers.spaces ?? { status: 200, json: SPACES }) : { status: 404, json: { error: 'unexpected' } };
    });
  }
  const writes = (h: ReturnType<typeof routes>) => h.calls.filter((call) => call.method !== 'GET');

  it('install prints the link once and that Google Chat requests are on', async () => {
    const url = 'https://overdeck.ai/i/google-chat/install?state=acct.nonce';
    const h = fakeDeps(() => ({ status: 200, json: { url, expiresAt: 1_700_000_900_000 } }));
    expect(await runIntegrationsInstall({ provider: 'google-chat' }, h.deps)).toBe(0);
    expect(h.calls).toEqual([{ method: 'POST', path: '/api/anywhere/integrations/install', body: { provider: 'google-chat' } }]);
    const lines = h.stdout().split('\n');
    expect(lines[0]).toMatch(/^Open this link in a browser to connect Google Chat to Overdeck\. It works once and expires at .+:$/);
    expect(lines.slice(1)).toEqual([url, 'This also turned on Google Chat requests on this machine: people on the allowlist can start agents here.']);
  });

  it('install says when overdeck.ai does not offer it, and nothing about requests', async () => {
    const h = fakeDeps(() => ({ status: 503, json: { error: 'overdeck.ai does not offer the Google Chat app yet' } }));
    expect(await runIntegrationsInstall({ provider: 'google-chat' }, h.deps)).toBe(1);
    expect(h.stderr()).toBe('overdeck.ai does not offer the Google Chat app yet');
    expect(h.stdout()).toBe('');
  });

  it('allow, disallow and uninstall use the only install, which is Google Chat', async () => {
    const allow = routes([ADA]);
    expect(await runIntegrationsAllow('Bo', {}, allow.deps)).toBe(0);
    expect(writes(allow)).toEqual([{ method: 'POST', path: `${PATH}/allowlist`, body: { add: [{ id: '1002', name: 'Bo' }], remove: [] } }]);
    expect(allow.stdout()).toBe(`Allowed Bo (1002) in the Google Chat connection of Ada Lovelace.\n${post('google-chat')}`);

    const disallow = routes([ADA]);
    expect(await runIntegrationsDisallow('Bo', {}, disallow.deps)).toBe(0);
    expect(writes(disallow)).toEqual([{ method: 'POST', path: `${PATH}/allowlist`, body: { add: [], remove: ['1002'] } }]);
    expect(disallow.stdout()).toBe('Removed Bo (1002) from the Google Chat connection of Ada Lovelace.');

    const uninstall = routes([ADA]);
    expect(await runIntegrationsUninstall({ yes: true }, uninstall.deps)).toBe(0);
    expect(writes(uninstall)).toEqual([{ method: 'DELETE', path: PATH }]);
    expect(uninstall.stdout()).toBe('Disconnected Google Chat for Ada Lovelace.');
  });

  it('says why nobody was changed, and what a disconnect deletes', async () => {
    const h = routes([ADA]);
    expect(await runIntegrationsAllow('Cy', {}, h.deps)).toBe(1);
    expect(await runIntegrationsDisallow('Ada Lovelace', {}, h.deps)).toBe(1);
    expect(await runIntegrationsUninstall({ provider: 'google-chat' }, h.deps)).toBe(1);
    expect(h.stderr().split('\n')).toEqual([
      'Nobody in the spaces of this connection matches Cy. Mention Overdeck in a space with them first.',
      'The connected person is always allowed and cannot be removed.',
      'This disconnects Google Chat and deletes the connection, its allowlist, its list of spaces and held messages. Run again with --yes.',
    ]);
    expect(writes(h)).toEqual([]);

    const none = routes([install()]);
    expect(await runIntegrationsDisallow('Bo', { provider: 'google-chat' }, none.deps)).toBe(1);
    expect(none.stderr()).toBe('No Google Chat connection. Run pan integrations install --provider google-chat.');
  });

  it('never guesses between a Linear install and a Google Chat connection with one name', async () => {
    const linear = install({ workspaceName: 'Ada Lovelace' });
    for (const workspace of [undefined, 'Ada Lovelace']) {
      const h = routes([linear, ADA]);
      expect(await runIntegrationsUninstall({ yes: true, workspace }, h.deps)).toBe(1);
      expect(h.stderr()).toBe('Several Linear or Google Chat installations; pick one with --workspace <id-or-name> or --provider <linear or google-chat>:\n  Linear · Ada Lovelace (ws-acme)\n  Google Chat · Ada Lovelace (1001)');
      expect(writes(h)).toEqual([]);
    }
    const all = routes([linear, install({ provider: 'slack', workspaceId: 'T0ACME' }), ADA]);
    expect(await runIntegrationsDisallow('Bo', { workspace: 'Gamma' }, all.deps)).toBe(1);
    expect(all.stderr()).toContain('No Linear, Slack or Google Chat installation matches Gamma. The installations are:');
  });

  it('list prints the Google name, the connected person, the on or off line and how to reconnect', async () => {
    const on = fakeDeps(() => listAnswer({ installs: [ADA], requests: [], delegation: { linear: false, slack: false, googleChat: true } }));
    expect(await runIntegrationsList({}, on.deps)).toBe(0);
    expect(on.stdout().split('\n')).toEqual([
      'Google Chat · Ada Lovelace (1001) · Active · events go to this machine',
      '  Connected person: Ada Lovelace (1001), always allowed',
      '  Allowed (1 of 200): Bo (1002)',
      '',
      'Google Chat requests run on this machine.',
      'Recent requests: none recorded.',
    ]);

    const off = fakeDeps(() => listAnswer({ installs: [{ ...ADA, status: 'reconnect' }] }));
    await runIntegrationsList({}, off.deps);
    expect(off.stdout()).toContain('Needs reconnect (run pan integrations install --provider google-chat on the machine');
    expect(off.stdout()).toContain('Google Chat requests are off on this machine: they are recorded and nothing runs. Connect Google Chat again from this machine, or set integrations.google_chat.delegation: true in ~/.overdeck/config.yaml.');

    const empty = fakeDeps(() => listAnswer({ installs: [] }));
    await runIntegrationsList({}, empty.deps);
    expect(empty.stdout().split('\n')[2]).toBe('For Google Chat: pan integrations install --provider google-chat.');
  });

  describe('space-defaults', () => {
    it('prints each space with its default, and stored ids that are not listed', async () => {
      const h = routes([install(), ADA]);
      expect(await runIntegrationsSpaceDefaults(undefined, undefined, {}, h.deps)).toBe(0);
      expect(h.stdout().split('\n')).toEqual([
        'Team (AAAA): site',
        'Web (BBBB): asks in the thread',
        'Web (CCCC): asks in the thread',
        'Space without a name (EEEE): asks in the thread',
        'DDDD (a direct message, a space Overdeck has left, or one of another connection): gone',
      ]);
      expect(writes(h)).toEqual([]);

      const json = routes([ADA], { spaces: { status: 200, json: { ...SPACES, truncated: true } } });
      await runIntegrationsSpaceDefaults(undefined, undefined, { json: true }, json.deps);
      expect(JSON.parse(json.stdout())).toMatchObject({ truncated: true, spaceProjects: SPACES.spaceProjects });
      const cut = routes([ADA], { spaces: { status: 200, json: { ...SPACES, truncated: true } } });
      await runIntegrationsSpaceDefaults(undefined, undefined, {}, cut.deps);
      expect(cut.stdout().split('\n').at(-1)).toBe('Showing only some of the spaces.');
    });

    it('sets a default by name or id, and clears one', async () => {
      const set = routes([ADA]);
      expect(await runIntegrationsSpaceDefaults('Team', 'site', {}, set.deps)).toBe(0);
      expect(writes(set)).toEqual([{ method: 'POST', path: `${PATH}/spaces`, body: { spaceId: 'AAAA', projectKey: 'site' } }]);
      expect(set.stdout()).toBe('Requests in Team now go to site.');

      const byId = routes([ADA]);
      expect(await runIntegrationsSpaceDefaults('CCCC', 'site', {}, byId.deps)).toBe(0);
      expect(writes(byId)[0]?.body).toEqual({ spaceId: 'CCCC', projectKey: 'site' });

      const clear = routes([ADA]);
      expect(await runIntegrationsSpaceDefaults('Team', undefined, { clear: true }, clear.deps)).toBe(0);
      expect(writes(clear)[0]?.body).toEqual({ spaceId: 'AAAA', projectKey: null });
      expect(clear.stdout()).toBe('Overdeck now asks in the thread in Team.');

      const stored = routes([ADA]);
      expect(await runIntegrationsSpaceDefaults('DDDD', undefined, { clear: true }, stored.deps)).toBe(0);
      expect(writes(stored)[0]?.body).toEqual({ spaceId: 'DDDD', projectKey: null });
    });

    it('prints the ids of two spaces with one name, and the spaces when none matches, and writes nothing', async () => {
      const two = routes([ADA]);
      expect(await runIntegrationsSpaceDefaults('Web', 'site', {}, two.deps)).toBe(1);
      expect(two.stderr()).toBe('Several spaces are named Web; pass one id:\n  Web (BBBB)\n  Web (CCCC)');
      const none = routes([ADA]);
      expect(await runIntegrationsSpaceDefaults('Ops', 'site', {}, none.deps)).toBe(1);
      expect(none.stderr()).toMatch(/^No space matches Ops\. The spaces are:\n {2}Team \(AAAA\)/);
      expect([...writes(two), ...writes(none)]).toEqual([]);
    });

    it('refuses a space without a project and a wrong --clear before any request', async () => {
      const h = routes([ADA]);
      expect(await runIntegrationsSpaceDefaults('Team', undefined, {}, h.deps)).toBe(1);
      expect(await runIntegrationsSpaceDefaults('Team', 'site', { clear: true }, h.deps)).toBe(1);
      expect(await runIntegrationsSpaceDefaults(undefined, undefined, { clear: true }, h.deps)).toBe(1);
      expect(h.stderr().split('\n')).toEqual(['Name a project key, or pass --clear.', 'Pass --clear with a space and without a project key.', 'Pass --clear with a space and without a project key.']);
      expect(h.calls).toEqual([]);
    });

    it('prints the refusal of the dashboard, and how to get a first space', async () => {
      const refused = routes([ADA], { write: { status: 400, json: { error: 'That project is not registered on this machine' } } });
      expect(await runIntegrationsSpaceDefaults('Team', 'nope', {}, refused.deps)).toBe(1);
      expect(refused.stderr()).toBe('That project is not registered on this machine');
      expect(refused.stdout()).toBe('');

      const empty = routes([ADA], { spaces: { status: 200, json: { ...SPACES, spaces: [], spaceProjects: {} } } });
      expect(await runIntegrationsSpaceDefaults(undefined, undefined, {}, empty.deps)).toBe(0);
      expect(empty.stdout()).toBe('Overdeck knows no space yet. Add Overdeck to a Google Chat space and mention it there, then run this again.');
    });
  });
});

describe('pan integrations: a conversation that answers in a chat place (PAN-7880)', () => {
  const ACME = install({ provider: 'slack', workspaceId: 'T0ACME' });
  const ADA = install({ provider: 'google-chat', workspaceId: '1001', workspaceName: 'Ada Lovelace' });
  const TIES = '/api/anywhere/chat-ties';
  const CHANNELS = { channels: [{ id: 'C1', name: 'design', isPrivate: false }, { id: 'C2', name: 'web', isPrivate: true }], truncated: false, channelProjects: {}, projects: [] };
  const SPACES = { spaces: [{ id: 'AAAA', name: 'Team' }, { id: 'BBBB', name: 'Web' }, { id: 'CCCC', name: 'Web' }, { id: 'EEEE', name: null }], truncated: false, spaceProjects: {}, projects: [] };
  const DESIGN = { id: 'tie-1', provider: 'slack', installationId: 'T0ACME', place: 'C1', placeLabel: '#design', conversation: { name: 'otter', id: 42, title: 'Design work' }, state: 'ok', waiting: 0 };

  function routes({ installs = [install(), ACME], ties = [DESIGN], write }: { installs?: InstallRow[]; ties?: object[]; write?: Answer } = {}) {
    return fakeDeps((method, path) => {
      if (method === 'POST') return write ?? { status: 200, json: { tie: DESIGN } };
      if (method === 'DELETE') return write ?? { status: 200, json: { ties: [] } };
      if (path === TIES) return { status: 200, json: { ties } };
      if (path.endsWith('?fresh=1')) return listAnswer({ installs });
      if (path === '/api/anywhere/integrations/slack/T0ACME/channels') return { status: 200, json: CHANNELS };
      return path === '/api/anywhere/integrations/google-chat/1001/spaces' ? { status: 200, json: SPACES } : { status: 404, json: { error: 'unexpected' } };
    });
  }
  const writes = (h: ReturnType<typeof routes>) => h.calls.filter((call) => call.method !== 'GET');

  it.each(['C1', '#design', 'design'])('connects the channel %s and says who can read the answers', async (place) => {
    const h = routes();
    expect(await runIntegrationsConnectConversation(place, 'conv/42', {}, h.deps)).toBe(0);
    expect(writes(h)).toEqual([{ method: 'POST', path: TIES, body: { provider: 'slack', installationId: 'T0ACME', place: 'C1', placeLabel: '#design', conversation: 'conv/42', replace: false } }]);
    expect(h.stdout()).toBe(`#design now answers from "Design work". Everyone there can read the answers.\n${post('slack')}`);
  });

  it.each([['AAAA', 'AAAA', 'Team'], ['Team', 'AAAA', 'Team'], ['EEEE', 'EEEE', 'Space without a name']])('connects the space %s', async (place, id, placeLabel) => {
    const h = routes({ installs: [ACME, ADA] });
    expect(await runIntegrationsConnectConversation(place, 'otter', { provider: 'google-chat', replace: true }, h.deps)).toBe(0);
    expect(writes(h)[0]?.body).toEqual({ provider: 'google-chat', installationId: '1001', place: id, placeLabel, conversation: 'otter', replace: true });
    expect(h.stdout()).toBe(`${placeLabel} now answers from "Design work". Everyone there can read the answers.\n${post('google-chat')}`);
  });

  it('prints only the answer with --json (PAN-8019)', async () => {
    const h = routes();
    expect(await runIntegrationsConnectConversation('C1', 'conv/42', { json: true }, h.deps)).toBe(0);
    expect(JSON.parse(h.stdout())).toEqual({ tie: DESIGN });
  });

  it('never guesses a place or an installation, and prints a refusal', async () => {
    const cases: Array<[ReturnType<typeof routes>, string, { provider?: string }, string]> = [
      [routes({ installs: [ADA] }), 'Web', {}, 'Several spaces are named Web; pass one id:\n  Web (BBBB)\n  Web (CCCC)'],
      [routes(), 'ops', {}, 'No channel matches ops. The channels are:\n  #design (C1)\n  #web (C2)'],
      [routes({ installs: [ACME, ADA] }), 'design', {}, 'Several Slack or Google Chat installations; pick one with --workspace <id-or-name> or --provider <slack or google-chat>:\n  Slack · Acme (T0ACME)\n  Google Chat · Ada Lovelace (1001)'],
      [routes(), 'design', { provider: 'linear' }, 'Unknown provider linear. Use slack or google-chat.'],
      [routes({ installs: [install()] }), 'design', {}, 'No Slack installation. Run pan integrations install --provider slack.'],
    ];
    for (const [h, place, options, text] of cases) {
      expect(await runIntegrationsConnectConversation(place, 'otter', options, h.deps)).toBe(1);
      expect(h.stderr()).toBe(text);
      expect(writes(h)).toEqual([]);
    }
    const refused = routes({ write: { status: 409, json: { error: 'This channel is already connected to "Other".' } } });
    expect(await runIntegrationsConnectConversation('design', 'otter', {}, refused.deps)).toBe(1);
    expect(refused.stderr()).toBe('This channel is already connected to "Other".');
    expect(refused.stdout()).toBe('');
  });

  it('lists the connections with their state', async () => {
    const h = routes({
      ties: [
        DESIGN,
        { ...DESIGN, place: 'C2', placeLabel: '#web', state: 'stopped', waiting: 1 },
        { ...DESIGN, provider: 'google-chat', place: 'AAAA', placeLabel: 'Team', conversation: null, state: 'archived', waiting: 2 },
      ],
    });
    expect(await runIntegrationsConnections({}, h.deps)).toBe(0);
    expect(h.stdout().split('\n')).toEqual([
      'Slack · #design (C1): answers from "Design work" (conv/42)',
      'Slack · #web (C2): answers from "Design work" (conv/42), which the operator stopped · 1 message waits',
      'Google Chat · Team (AAAA): its conversation is archived or gone, connect another one · 2 messages wait',
    ]);
    const at = (minutes: number) => ({ at: new Date(h.deps.now() - minutes * 60_000).toISOString(), writer: 'Bob', words: 'why?' });
    const queued = routes({ ties: [{ ...DESIGN, waiting: 2, queue: [at(4), at(1)] }, { ...DESIGN, waiting: 1, queue: [at(4)] }, { ...DESIGN, queue: [] }] });
    await runIntegrationsConnections({}, queued.deps);
    expect(queued.stdout().split('\n').map((line) => line.split('(conv/42)')[1])).toEqual([' · 2 messages wait, the oldest came 4 min ago', ' · 1 message waits, it came 4 min ago', '']);
    const none = routes({ ties: [] });
    await runIntegrationsConnections({}, none.deps);
    expect(none.stdout()).toBe('No channel or space is connected to a conversation.');
    const json = routes();
    await runIntegrationsConnections({ json: true }, json.deps);
    expect(JSON.parse(json.stdout())).toEqual({ ties: [DESIGN] });
  });

  it('disconnects by id or name, and asks when two connections share the place', async () => {
    for (const place of ['C1', 'design', '#design', 'tie-1']) {
      const h = routes();
      expect(await runIntegrationsDisconnectConversation(place, {}, h.deps)).toBe(0);
      expect(writes(h)).toEqual([{ method: 'DELETE', path: `${TIES}/tie-1` }]);
      expect(h.stdout()).toBe('#design is no longer connected to a conversation.');
    }
    const two = routes({ ties: [DESIGN, { ...DESIGN, id: 'tie-2', installationId: 'T0GAMMA' }] });
    expect(await runIntegrationsDisconnectConversation('design', {}, two.deps)).toBe(1);
    expect(two.stderr()).toMatch(/^Several connected places match design; pass the id at the start of one line:\n {2}tie-1 {2}Slack · #design \(C1\)/);
    const none = routes({ ties: [] });
    expect(await runIntegrationsDisconnectConversation('design', {}, none.deps)).toBe(1);
    expect(none.stderr()).toBe('design is not connected to a conversation.');
    expect([...writes(two), ...writes(none)]).toEqual([]);
  });

  it('send-answer lists without an id and posts with one (PAN-7990)', async () => {
    const TEAM = { ...DESIGN, id: 'tie-9', provider: 'google-chat', installationId: '1001', place: 'AAAA', placeLabel: 'Team' };
    const PATH = `${TIES}/tie-9/answers`;
    const ANSWERS = [{ id: 'a2', at: '2026-12-29T11:25:00.000Z', text: `The build\n\u001b[31mfails. ${'x'.repeat(100)}` }, { id: 'a1', at: '2026-12-29T09:00:00.000Z', text: 'Since Monday.' }];
    const dashboard = (answers: object[] = ANSWERS, sent: Answer = { status: 200, json: { posted: true } }) =>
      fakeDeps((method, path) => (path === TIES ? { status: 200, json: { ties: [DESIGN, TEAM] } } : path !== PATH ? { status: 404, json: { error: 'unexpected' } } : method === 'POST' ? sent : { status: 200, json: { answers } }));

    const list = dashboard();
    expect(await runIntegrationsSendAnswer('Team', undefined, {}, list.deps)).toBe(0);
    expect(list.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([`GET ${TIES}`, `GET ${PATH}`]);
    const time = (at: string) => new Date(at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
    const words = `The build [31mfails. ${'x'.repeat(100)}`.slice(0, 80);
    expect(list.stdout().split('\n').slice(1)).toEqual([`  a2  ${time(ANSWERS[0]!.at)}  ${words}`, `  a1  ${time(ANSWERS[1]!.at)}  Since Monday.`]);
    expect(list.stdout()).toContain('to send one to Team, where everyone can read it:');

    const send = dashboard();
    expect(await runIntegrationsSendAnswer('AAAA', 'a1', {}, send.deps)).toBe(0);
    expect(send.calls.at(-1)).toEqual({ method: 'POST', path: PATH, body: { answer: 'a1' } });
    expect(send.stdout()).toBe('Sent to Team.');

    const empty = dashboard([]);
    expect(await runIntegrationsSendAnswer('Team', undefined, {}, empty.deps)).toBe(0);
    expect(empty.stdout()).toBe('The conversation of Team has no answer yet.');
    const json = dashboard();
    await runIntegrationsSendAnswer('Team', undefined, { json: true }, json.deps);
    expect(JSON.parse(json.stdout())).toEqual({ answers: ANSWERS });

    const refused = dashboard(ANSWERS, { status: 502, json: { error: 'Google Chat did not confirm the post.' } });
    expect(await runIntegrationsSendAnswer('Team', 'a1', {}, refused.deps)).toBe(1);
    expect([refused.stdout(), refused.stderr()]).toEqual(['', 'Google Chat did not confirm the post.']);
    const unknown = dashboard();
    expect(await runIntegrationsSendAnswer('Ops', 'a1', {}, unknown.deps)).toBe(1);
    expect(unknown.calls).toHaveLength(1);
  });
});
