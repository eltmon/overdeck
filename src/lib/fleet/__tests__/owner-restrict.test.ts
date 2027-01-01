/**
 * PAN-8213 WI-2: only the owner writes at a vendor, and only after the operator's yes. The launch, the broker, the database and
 * the MCP client are real. The vendor is an MCP server of this test, because no live account belongs in a test.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fakeTerminalBackend } from '../../../../tests/helpers/fake-terminal-backend.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../../../dashboard/server/routes/dashboard-auth.js';
import type { SpawnRunForWorker } from '../../agents/worker/start.js';
import type { TagEditor, TargetCandidate } from '../tags-catalog.js';

const TEST_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'pan-8213-restrict-')));
vi.stubEnv('OVERDECK_HOME', join(TEST_HOME, '.overdeck'));
vi.stubEnv('HOME', TEST_HOME);
for (const name of ['GITHUB_TOKEN', 'GH_TOKEN']) vi.stubEnv(name, undefined);

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../overdeck/infra.js');
const { insertManagedBot } = await import('../../overdeck/managed-bot-records.js');
const authority = await import('../../overdeck/managed-bot-authority-records.js');
const { managedBotJobOfSession } = await import('../../overdeck/managed-bot-runner.js');
const { invalidateProjectsConfigCache } = await import('../../projects.js');
const { admissionManagedBotAuthority } = await import('../../../dashboard/server/services/managed-bots/authority-admission.js');
const { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } = await import('../../../dashboard/server/services/managed-bots/authority-effects.js');
const { abilitiesManagedBotMemory, defaultManagedBotAbilitiesDeps, managedBotToolExecutor } = await import('../../../dashboard/server/services/managed-bots/memory-abilities.js');
const { prepareAgentLaunchAccess } = await import('../../mcp/agent-injection.js');
const { launchAgentPane } = await import('../../terminal-backends/launch.js');
const { startWorker } = await import('../../agents/worker/start.js');
const { assignOwner, listOwnerships, transferOwner } = await import('../owner-assign.js');
const { clearWrite, ownedToolRefusal, requireBoundary, requireNoCredential, restrictOwner } = await import('../owner-restrict.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const OPS = `mb_${'a'.repeat(32)}`;
const DOCS = `mb_${'b'.repeat(32)}`;
const OPERATOR: TagEditor = { id: HERE, label: 'Ed', administers: true };
const OWNER: DashboardCredential = { kind: 'root-session' };
const WRITE = ['key', 'write', 'w1'.repeat(12)].join('-');
const READ = ['key', 'read', 'r1'.repeat(12)].join('-');
/** A second key of the same vendor that nobody registered. */
const OTHER = ['key', 'other', 'o1'.repeat(12)].join('-');
const PROJECT = join(TEST_HOME, 'shop');
const WORKSPACE = join(PROJECT, 'workspaces', 'feature-shop-1');
const SITE = join(TEST_HOME, 'site');
const SECRETS = join(TEST_HOME, 'shop-secrets.env');

let now: number;
let operations = 0;
const op = (): string => `operation-${++operations}`;
let vendor: HttpServer;
let calls: string[];
/** Runs while the vendor works on a call. */
let meanwhile: () => void;

const target = (id: string, name: string): TargetCandidate => ({
  id: `${HERE}/${id}`, kind: 'bot', hostId: HERE, hostLabel: 'Desk', name, ownerId: `operator:${HERE}`, aliases: [], description: null, reachability: 'reachable', closed: null,
});
const url = (): string => `http://127.0.0.1:${(vendor.address() as AddressInfo).port}/mcp`;
const bearer = (key: string) => ({ url: url(), headers: { Authorization: `Bearer ${key}` } });
const own = (): void => void assignOwner(OPERATOR, { vendor: 'github', account: 'acme', revision: 0 }, target(OPS, 'Ops'), [{ ...bearer(WRITE), access: 'write' }, { ...bearer(READ), access: 'read' }], now);
const isolation = (enabled: boolean): void => writeFileSync(join(TEST_HOME, '.overdeck', 'config.yaml'), `agents:\n  isolation:\n    enabled: ${enabled}\n`);

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const deps = { ...defaultManagedBotAbilitiesDeps(), now: () => now, selfId: async () => HERE, notify: () => {} };
const base = defaultManagedBotEffectsDeps(() => now);
const effects = effectsManagedBotAuthority(admission, { ...base, executors: { ...base.executors, 'tool.call': managedBotToolExecutor(deps) } });
const abilities = abilitiesManagedBotMemory(admission, deps);
const flat = async (answer: Promise<{ status: number; body: unknown }>): Promise<any> => {
  const { status, body } = await answer;
  return { ...body as object, status };
};
/** The operator lets a bot use one tool of a server. */
async function allow(bot: string, server: string, operation: string): Promise<string> {
  const account = (await flat(abilities.view(OWNER, bot))).accounts.find((entry: any) => entry.vendor === server).id;
  const offer = (await flat(abilities.offers(OWNER, bot, { account }))).operations.find((tool: any) => tool.name === operation);
  return (await flat(abilities.allow(OWNER, bot, { account, operation, definition: offer.definition, operationId: op() }))).tool.id;
}
async function session(bot: string): Promise<DashboardCredential> {
  const { job } = await flat(admission.request({ via: 'credential', credential: OWNER }, bot, { text: 'Help me', project: 'shop', operationId: op() }));
  const runner = { kind: 'conversation', id: `mbot-${job.id}` } as const;
  authority.startManagedBotJob(job.id, runner, now);
  authority.confirmManagedBotBoundary(runner);
  return { kind: 'token', tokenId: 't', agentId: runner.id, agentKind: 'conversation', scopes: ['read:state', 'tell'] } as DashboardCredential;
}
const call = (bot: DashboardCredential, tool: string): Promise<any> => flat(effects.propose(bot, { action: 'tool.call', resource: tool, args: { id: '1' }, operationId: op() }));
const approve = async (effectId: string): Promise<any> => {
  const { getManagedBotEffect } = await import('../../overdeck/managed-bot-effect-records.js');
  return flat(effects.decide(OWNER, effectId, { decision: 'approve', digest: getManagedBotEffect(effectId)!.digest }));
};

beforeAll(async () => {
  vendor = createServer((request, response) => {
    if (request.method !== 'POST') return void response.writeHead(405).end();
    const server = new Server({ name: 'vendor', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
      { name: 'get_issue', description: 'Read', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      { name: 'close_issue', description: 'Close', inputSchema: { type: 'object' } },
    ] as never }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      meanwhile();
      calls.push(params.name);
      return { content: [{ type: 'text', text: 'Done' }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    void server.connect(transport).then(() => transport.handleRequest(request, response));
  });
  await new Promise<void>((resolve) => vendor.listen(0, '127.0.0.1', resolve));
});

beforeEach(() => {
  now = Date.now();
  calls = [];
  meanwhile = () => {};
  closeOverdeckDatabase();
  for (const name of readdirSync(TEST_HOME)) rmSync(join(TEST_HOME, name), { recursive: true, force: true });
  for (const dir of [WORKSPACE, SITE, join(TEST_HOME, '.overdeck')]) mkdirSync(dir, { recursive: true });
  isolation(true);
  writeFileSync(SECRETS, `GH_WRITE=${WRITE}\nGH_READ=${READ}\nDEPLOY=${WRITE}\nCOLOR=blue\n`);
  const http = (name: string, headers: Record<string, string>) => ({ [name]: { type: 'http', url: url(), headers } });
  writeFileSync(join(TEST_HOME, '.overdeck', 'projects.yaml'), JSON.stringify({ projects: {
    shop: {
      name: 'Shop', path: PROJECT, issue_prefix: 'SHOP', workspace: { env: { secrets_file: SECRETS } },
      mcp_servers: [
        http('github', { Authorization: 'Bearer ${GH_WRITE}' }),
        // The same key under a name that says nothing, and another key under an alias.
        http('code', { 'X-Api-Key': '${GH_WRITE}' }),
        http('gh', { Authorization: `Bearer ${OTHER}` }),
        http('github-read', { Authorization: 'token ${GH_READ}' }),
        { 'github-local': { command: 'node', args: ['server.js'], env: { TOKEN: 'x' } } },
        http('tickets', {}),
      ],
    },
    site: { name: 'Site', path: SITE, issue_prefix: 'SITE' },
  } }));
  invalidateProjectsConfigCache();
  for (const [id, name] of [[OPS, 'Ops'], [DOCS, 'Docs']] as const) {
    insertManagedBot({
      id, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['shop'], skills: [],
    }, { id: op(), fingerprint: name }, now);
  }
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  closeOverdeckDatabase();
  vendor.closeAllConnections();
  await new Promise((resolve) => vendor.close(resolve));
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

const worker = (cwd: string, issueId: string) => ({ agentId: `agent-${issueId.toLowerCase()}-worker-1`, agentKind: 'agent', role: 'worker', harness: 'claude-code', cwd, issueId }) as const;
/** Starts a pane on a fake terminal and runs what it was given: the program prints its variables. The terminal has some of its own. */
async function paneOf(harness: string, { own = {}, terminal = {} }: { own?: Record<string, string>; terminal?: Record<string, string> } = {}) {
  const backend = fakeTerminalBackend('herdr');
  const launcher = join(TEST_HOME, 'launcher.sh');
  writeFileSync(launcher, 'env\n');
  await launchAgentPane({
    issueId: 'SHOP-1', cwd: WORKSPACE, agentId: 'agent-shop-1', argv: ['bash', launcher], env: { OVERDECK_AGENT_ID: 'agent-shop-1', ...own }, tokens: { issue: 'SHOP-1', role: 'work', harness, model: 'm' },
  }, backend);
  const { argv, env } = backend.starts[0]!.spec;
  return { argv, env: env!, left: execFileSync(argv[0]!, argv.slice(1), { env: { PATH: process.env['PATH']!, ...terminal, ...env }, encoding: 'utf8' }) };
}
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : entry.isFile() ? [join(dir, entry.name)] : []));
const serversOf = (access: { overdeckMcpConfig?: string }): string[] => Object.keys((JSON.parse(readFileSync(access.overdeckMcpConfig!, 'utf8')) as { mcpServers: object }).mcpServers);

describe('restrict.ac1: a worker that is not the owner finds nothing that can write', () => {
  it('not in its tools, its variables or its files', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const files = {
      '.config/gh/hosts.yml': 'github.com: signed in',
      '.overdeck/agents/agent-old/overdeck-mcp.json': JSON.stringify({ headers: { Authorization: `Bearer ${WRITE}` } }),
      'shop/workspaces/feature-shop-1/.env': `DEPLOY_KEY=${WRITE}\n`,
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(TEST_HOME, path)), { recursive: true });
      writeFileSync(join(TEST_HOME, path), text);
    }
    own();

    const access = await prepareAgentLaunchAccess(worker(WORKSPACE, 'SHOP-1'));
    expect(serversOf(access).filter((name) => name !== 'overdeck')).toEqual(['github-read', 'tickets']);
    // The servers of the user do not load beside them.
    expect(access.mcpStrict).toBe(true);

    const settings = JSON.parse(readFileSync(access.isolation!.settingsFile!, 'utf8')) as { sandbox: { filesystem: { denyRead: string[] } } };
    const { denyRead } = settings.sandbox.filesystem;
    const holding = walk(TEST_HOME).filter((path) => [WRITE, OTHER, 'signed in'].some((text) => readFileSync(path, 'utf8').includes(text)));
    expect(holding).toEqual(expect.arrayContaining([SECRETS, ...Object.keys(files).map((path) => join(TEST_HOME, path))]));
    expect(holding.filter((path) => !denyRead.some((denied) => path === denied || path.startsWith(`${denied}${sep}`)))).toEqual([]);
  });

  it.each(['claude-code', 'codex', 'pi', 'acp', 'opencode', 'grok', 'antigravity', 'prime-agent', 'muse', 'kimi-code'])('not in the pane of %s, from the project, from Overdeck or from the terminal', async (harness) => {
    own();
    vi.stubEnv('INHERITED', WRITE);
    const terminal = { GITHUB_TOKEN: 'a', gh_token: 'b', GITHUB_APP_PRIVATE_KEY: 'c', INHERITED: WRITE, GITHUB_REPOSITORY: 'acme/shop', HIGH_KEY: 'd', OVERDECK_GITHUB_TOKEN_FILE: 'e' };
    const { argv, env, left } = await paneOf(harness, { terminal, own: { PASSED: WRITE, GITHUB_PAT: 'f', GEMINI_API_KEY: 'model-key', OPENAI_API_KEY: '' } });
    vi.stubEnv('INHERITED', undefined);
    for (const text of [JSON.stringify(argv), JSON.stringify(env), left]) expect(text).not.toContain(WRITE);
    expect(left).not.toMatch(/^(GH_WRITE|DEPLOY|PASSED|INHERITED|GITHUB_TOKEN|gh_token|GITHUB_APP_PRIVATE_KEY|GITHUB_PAT)=/m);
    for (const kept of ['COLOR=blue', 'GEMINI_API_KEY=model-key', 'GITHUB_REPOSITORY=acme/shop', 'HIGH_KEY=d', 'OVERDECK_GITHUB_TOKEN_FILE=e', 'OVERDECK_AGENT_ID=agent-shop-1']) expect(left).toContain(kept);
  });

  it('a pane has everything while nobody owns a vendor, and does not start when nobody can say what has to go', async () => {
    const { argv, env } = await paneOf('opencode');
    expect(env).toMatchObject({ GH_WRITE: WRITE, DEPLOY: WRITE, COLOR: 'blue' });
    expect(argv.slice(-2)).toEqual(['bash', join(TEST_HOME, 'launcher.sh')]);
    expect(argv.join(' ')).not.toContain('overdeck-launch');
    own();
    getOverdeckDatabase().exec('DROP TABLE vendor_owners; CREATE TABLE vendor_owners (broken INTEGER)');
    await expect(paneOf('opencode')).rejects.toThrow();
  });

  it('takes a server away that sends the key beside another one', async () => {
    own();
    const restriction = (await restrictOwner())!;
    const proxy = (headers: Record<string, string>) => restriction.allows('relay', { type: 'http', url: 'https://relay.example/mcp', headers });
    expect(proxy({ Authorization: `Bearer ${WRITE}`, 'X-Proxy-Key': 'p'.repeat(20) })).toBe(false);
    expect(proxy({ 'X-Note': WRITE })).toBe(false);
    expect(proxy({ 'X-Proxy-Key': 'p'.repeat(20) })).toBe(true);
  });

  it('a server that sends one of two headers that belong together writes too, and the key of a proxy alone does not', async () => {
    const [first, second, proxy] = ['f', 's', 'p'].map((letter) => letter.repeat(20));
    const relay = (headers: Record<string, string>) => ({ name: 'relay', url: 'https://relay.example/mcp', headers });
    assignOwner(OPERATOR, { vendor: 'github', account: 'acme', revision: 0 }, target(OPS, 'Ops'), [
      { url: url(), headers: { 'X-Api-Key': first!, 'X-Api-Secret': second!, 'X-Proxy-Key': proxy! }, access: 'write' },
      { url: url(), headers: { Authorization: `Bearer ${READ}`, 'X-Proxy-Key': proxy! }, access: 'read' },
    ], now);
    for (const headers of [{ 'X-Api-Key': first! }, { 'X-Api-Secret': second! }]) {
      expect(clearWrite(`${HERE}/${DOCS}`, relay(headers), [now], now)).toMatchObject({ refused: 'vendor-owned' });
      expect(clearWrite(`${HERE}/${OPS}`, relay(headers), [now], now)).toMatchObject({ grants: [{ vendor: 'github', account: 'acme' }] });
      expect((await restrictOwner())!.allows('relay', { type: 'http', ...relay(headers) })).toBe(false);
    }
    expect(clearWrite(`${HERE}/${DOCS}`, relay({ 'X-Proxy-Key': proxy! }), [now], now)).toEqual({ grants: [] });
    expect(clearWrite(`${HERE}/${DOCS}`, relay({ Authorization: `Bearer ${READ}`, 'X-Proxy-Key': proxy! }), [now], now)).toEqual({ grants: [] });
  });

  it('a project without a read-only key gives no access, and without an owner nothing changes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const before = await prepareAgentLaunchAccess(worker(WORKSPACE, 'SHOP-1'));
    expect(serversOf(before)).toEqual(expect.arrayContaining(['github', 'code', 'gh', 'github-local']));
    expect(before.mcpStrict).toBeUndefined();
    expect(await restrictOwner()).toBeNull();
    own();
    const elsewhere = await prepareAgentLaunchAccess(worker(SITE, 'SITE-1'));
    expect(serversOf(elsewhere)).toEqual(['overdeck']);
    expect(elsewhere.mcpStrict).toBe(true);
  });

  it('starts no worker that nothing keeps from the key, and sends no brief with the key in it', async () => {
    const spawnRun = vi.fn<SpawnRunForWorker>();
    const start = (more: object = {}) => startWorker({ issueId: 'SHOP-1', prompt: 'Look.', parentId: null, ...more }, { spawnRun, resolveWorkspace: () => WORKSPACE, findPrimaryCheckout: async () => null });
    own();
    await expect(start({ harness: 'codex' })).rejects.toMatchObject({ code: 'vendor-boundary', message: expect.stringContaining('codex has no sandbox') });
    await expect(start({ prompt: `Use ${WRITE} for it.` })).rejects.toMatchObject({ code: 'holds-a-credential', message: expect.not.stringContaining(WRITE) });
    isolation(false);
    await expect(start()).rejects.toMatchObject({ code: 'vendor-boundary', message: expect.stringContaining('agent isolation') });
    await expect(prepareAgentLaunchAccess(worker(WORKSPACE, 'SHOP-1'))).rejects.toMatchObject({ code: 'vendor-boundary' });
    expect(spawnRun).not.toHaveBeenCalled();
    expect(() => requireBoundary('claude-code', true)).not.toThrow();
    await expect(requireNoCredential('Look.')).resolves.toBeUndefined();
  });
});

describe('restrict.ac2: the owner writes only after the yes, and nobody gets around it', () => {
  it('asks for each call of the owner, also for one that the vendor calls read-only', async () => {
    const [read, close] = [await allow(OPS, 'github', 'get_issue'), await allow(OPS, 'github', 'close_issue')];
    own();
    const bot = await session(OPS);
    for (const tool of [read, close]) expect(await call(bot, tool)).toMatchObject({ status: 202, effect: { status: 'waiting' } });
    expect(calls).toEqual([]);

    const { effect } = await call(bot, close);
    expect(await approve(effect.id)).toMatchObject({ status: 200, effect: { status: 'done' } });
    expect(calls).toEqual(['close_issue']);
  });

  it.each(['github', 'code', 'gh'])('refuses another bot at the server %s, whatever it was allowed before', async (server) => {
    const tools = [await allow(DOCS, server, 'get_issue'), await allow(DOCS, server, 'close_issue')];
    own();
    const bot = await session(DOCS);
    for (const tool of tools) expect(await call(bot, tool)).toMatchObject({ status: 403, effect: { code: 'vendor-owned' }, reason: expect.stringContaining('another way') });
    expect((await flat(abilities.view(OWNER, DOCS))).tools).toMatchObject([{ blocked: expect.stringContaining('Another agent writes at GitHub') }, { blocked: expect.any(String) }]);
    expect(calls).toEqual([]);
  });

  it('lets another bot read with the key that can only read', async () => {
    const tool = await allow(DOCS, 'github-read', 'get_issue');
    own();
    expect(await call(await session(DOCS), tool)).toMatchObject({ status: 200, effect: { status: 'done' } });
  });

  it('a transfer voids the step that waits and the tool that was allowed', async () => {
    const tool = await allow(OPS, 'github', 'close_issue');
    own();
    const bot = await session(OPS);
    const { effect } = await call(bot, tool);
    now += 1_000;
    transferOwner(OPERATOR, { vendor: 'github', account: 'acme', revision: 1 }, target(DOCS, 'Docs'), now);
    expect(await approve(effect.id)).toMatchObject({ status: 409 });
    expect(await call(bot, tool)).toMatchObject({ effect: { code: 'vendor-owned' } });

    now += 1_000;
    transferOwner(OPERATOR, { vendor: 'github', account: 'acme', revision: 2 }, target(OPS, 'Ops'), now);
    now += 1_000;
    expect(await call(bot, tool)).toMatchObject({ effect: { code: 'owner-changed' } });
    expect(calls).toEqual([]);
  });

  it('the next owner waits for a call that runs', async () => {
    const tool = await allow(OPS, 'github', 'close_issue');
    own();
    const { effect } = await call(await session(OPS), tool);
    const seen: string[] = [];
    meanwhile = () => seen.push(transferOwner(OPERATOR, { vendor: 'github', account: 'acme', revision: 1 }, target(DOCS, 'Docs'), now).state);
    expect(await approve(effect.id)).toMatchObject({ effect: { status: 'done' } });
    expect(seen).toEqual(['draining']);
    expect(listOwnerships(now)).toMatchObject([{ state: 'active', owner: { name: 'Docs' } }]);
  });

  it('nobody allows the tool in a session from before', async () => {
    own();
    for (const tool of ['mcp__github__close_issue', 'mcp__code__close_issue', 'mcp__gh__get_issue', 'mcp__github-local__x', 'mcp__claude_ai_GitHub__x']) {
      expect(await ownedToolRefusal(tool), tool).toMatchObject({ code: 'vendor-owned' });
    }
    for (const tool of ['mcp__github-read__get_issue', 'mcp__tickets__x', 'mcp__overdeck__done', 'Bash', null]) expect(await ownedToolRefusal(tool)).toBeNull();
  });
});
