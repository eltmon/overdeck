/**
 * PAN-8204 WI-2: a role, `pan worker run` and `delegate_task` on a custom gateway's model.
 * The launcher is the real one; `pi` is a stand-in that finds its model, address and key the way pi does.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-launch-home-'));
  process.env.OVERDECK_HOME = path.join(dir, 'overdeck');
  return { home: dir };
});

import { workerListCommand, workerRunCommand, WORKER_EXIT, type WorkerCliDeps } from '../../../cli/commands/worker.js';
import { handleFleetWorker, type FleetWorkerDeps } from '../../../dashboard/server/routes/fleet-work.js';
import { handleSelfWorkerStart, handleSelfWorkerWait } from '../../../dashboard/server/routes/self-workers.js';
import type { AgentState } from '../../agents/agent-state-read.js';
import { getProviderEnvForModel, getProviderExportsForModel } from '../../agents/provider-env.js';
import { listWorkers } from '../../agents/worker/list.js';
import { writeWorkerReport } from '../../agents/worker/report.js';
import { startWorker, type SpawnRunForWorker, type StartWorkerOptions } from '../../agents/worker/start.js';
import { clearConfigCache, loadConfigSync } from '../../config-yaml/load.js';
import { resolveModel } from '../../config-yaml/roles.js';
import { canUseHarness, POLICY_RUNTIME_NAMES } from '../../harness-policy.js';
import { generateLauncherScript } from '../../launcher-generator.js';
import { DELEGATE_TOOLS } from '../../mcp/tools-delegate.js';
import type { ToolContext } from '../../mcp/tool.js';
import { qualifyPiModel } from '../../providers.js';
import type { RuntimeName } from '../../runtimes/types.js';
import { writeGatewayKey } from '../gateway-keys.js';
import { GatewayLaunchError, launchGateway, provisionGatewayModel } from '../gateway-launch.js';

const overdeckHome = join(home, 'overdeck');
const workspace = join(home, 'project', 'workspaces', 'feature-pan-9');
const piDir = join(home, 'pi-agent');
const binDir = join(home, 'bin');
const MODEL = 'custom:acme/vendor/nested/model';
/** Built at run time: a literal would look like a leaked key to a push scan. */
const testKey = ['sk', 'launch', 'y'.repeat(24)].join('-');

/** Resolves `--model <provider>/<id>` in models.json, reads the key from the named variable, and sends one request. */
const PI_STAND_IN = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
const model = argv[argv.indexOf('--model') + 1];
const { providers } = JSON.parse(fs.readFileSync(process.env.PI_CODING_AGENT_DIR + '/models.json', 'utf8'));
const name = Object.keys(providers).find((id) => model.startsWith(id + '/'));
const { baseUrl, apiKey, headers, models } = providers[name];
const id = model.slice(name.length + 1);
if (!models.some((known) => known.id === id)) throw new Error('no such model');
const others = Object.keys(process.env).filter((key) => key.startsWith('GATEWAY_') && '$' + key !== apiKey);
fetch(baseUrl + '/chat/completions', {
  method: 'POST',
  headers: { ...headers, authorization: 'Bearer ' + process.env[apiKey.slice(1)] },
  body: JSON.stringify({ model: id, others, argv }),
}).then((r) => r.json()).then((answer) => console.log(answer.choices[0].message.content));
`;

interface Seen { url: string | undefined; authorization: string | undefined; model: string; others: string[]; argv: string[] }
let server: Server;
let seen: Seen[];

function configure(custom: Record<string, unknown>, rest: Record<string, unknown> = {}): void {
  writeFileSync(join(overdeckHome, 'config.yaml'), JSON.stringify({ models: { providers: { custom } }, ...rest }));
  clearConfigCache();
}

beforeEach(async () => {
  for (const dir of [overdeckHome, workspace, piDir, binDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(binDir, 'pi'), PI_STAND_IN);
  chmodSync(join(binDir, 'pi'), 0o755);
  vi.stubEnv('PI_CODING_AGENT_DIR', piDir);
  vi.stubEnv('PATH', `${binDir}${delimiter}${process.env.PATH}`);
  seen = [];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url, authorization: req.headers.authorization, ...JSON.parse(body) });
      res.end(JSON.stringify({ choices: [{ message: { content: 'The gateway answered.' } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  configure({ acme: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, models: ['vendor/nested/model'] } });
  await writeGatewayKey('GATEWAY_ACME_KEY', testKey);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  for (const dir of [overdeckHome, piDir]) rmSync(dir, { recursive: true, force: true });
});
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

/** Runs the launcher `spawnRun` would write for this agent, and answers what the harness printed. */
async function runLauncher(agentId: string, model: string, role: 'worker' | 'review'): Promise<string> {
  const agentDir = join(overdeckHome, 'agents', agentId);
  mkdirSync(agentDir, { recursive: true });
  const script = join(agentDir, 'launcher.sh');
  writeFileSync(script, generateLauncherScript({
    role, harness: 'pi', model, workingDir: workspace, changeDir: false, baseCommand: 'pi',
    piMode: 'tui', piEffort: 'high', piSessionDir: agentDir, promptInline: 'Review.',
    providerExports: await getProviderExportsForModel(model, 'pi'),
  }), { mode: 0o700 });
  expect(await getProviderEnvForModel(model, 'pi')).toEqual({});
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [script], { cwd: workspace, env: { ...process.env, GATEWAY_OTHER_KEY: 'of-another-gateway' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => { if (code === 0) resolve(out.trim()); else reject(new Error(err)); });
  });
}

const spawnRun: SpawnRunForWorker = async (_issue, _role, options) => {
  const answer = await runLauncher(options.agentId, options.model!, 'worker');
  writeFileSync(join(overdeckHome, 'agents', options.agentId, 'state.json'), '{}');
  await writeWorkerReport(options.agentId, { body: answer });
  return {} as AgentState;
};
const start = (options: StartWorkerOptions, run: SpawnRunForWorker = spawnRun) =>
  startWorker(options, { resolveWorkspace: () => workspace, findPrimaryCheckout: async () => null, spawnRun: run, reserveBudget: async () => undefined, releaseBudget: async () => undefined });

function cli(run?: SpawnRunForWorker) {
  const out: string[] = [];
  const err: string[] = [];
  const deps = {
    startWorker: (options: StartWorkerOptions) => start(options, run),
    waitForWorkerReport: async (id: string) => ({ kind: 'report', report: (await listWorkers()).find((worker) => worker.id === id)!.latestReport! }),
    listWorkers,
    isAlive: async () => ({ alive: true, paneAlive: true }),
    workerExists: async () => false,
    stdinIsTTY: () => false,
    env: { OVERDECK_AGENT_ID: 'agent-pan-9' },
    stdout: (text: string) => { out.push(text); },
    stderr: (text: string) => { err.push(text); },
  } as unknown as WorkerCliDeps;
  return { deps, out, err };
}

const expectedRequest = { url: '/v1/chat/completions', authorization: `Bearer ${testKey}`, model: 'vendor/nested/model', others: [] };

/** Every file below the Overdeck home that holds the key. */
function filesWithKey(dir = overdeckHome): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return filesWithKey(path);
    return readFileSync(path).includes(testKey) ? [path.slice(overdeckHome.length + 1)] : [];
  });
}

describe('a read-only worker', () => {
  it('started with pan worker run reports, and the key is in no output, argument or list', async () => {
    const { deps, out, err } = cli();
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'Review.', model: MODEL, readOnly: true }, deps)).toBe(WORKER_EXIT.done);
    expect(out).toEqual(['The gateway answered.']);
    expect(seen).toMatchObject([expectedRequest]);

    await workerListCommand({ json: true }, deps);
    expect([...out, ...err, ...seen[0]!.argv].join('\n')).not.toContain(testKey);
    expect(readFileSync(join(piDir, 'models.json'), 'utf8')).not.toContain(testKey);
    expect(filesWithKey().sort()).toEqual(['agents/agent-pan-9-worker-1/launcher.sh', 'secrets/gateways/GATEWAY_ACME_KEY']);
    expect(statSync(join(overdeckHome, 'agents', 'agent-pan-9-worker-1', 'launcher.sh')).mode & 0o077).toBe(0);
  });

  type Credential = Parameters<typeof handleSelfWorkerStart>[0];
  const conversation = { kind: 'token', tokenId: 't', scopes: ['operate'], agentId: 'lead', agentKind: 'conversation', role: 'conversation' } as Credential;
  const workAgent = { kind: 'token', tokenId: 't', scopes: ['operate'], agentId: 'agent-pan-9', agentKind: 'agent', role: 'work' } as Credential;

  function delegate(agent: Credential, run?: SpawnRunForWorker) {
    const caller = {
      getAgentState: () => ({ workspace, issueId: 'PAN-9' }),
      getConversationByName: () => ({ cwd: workspace, tmuxSession: 'conv-lead', issueId: 'PAN-9' }),
    };
    const fleet = {
      issueOrigin: async () => null,
      resolveTarget: async () => ({ ok: true, self: true, environmentId: 'here', label: 'here', reason: null }),
      startLocal: (options: StartWorkerOptions) => start(options, run),
    } as unknown as FleetWorkerDeps;
    const ctx = {
      api: {
        request: async (method: string, path: string, body?: unknown) => {
          const url = new URL(path, 'http://dashboard');
          const answer = method === 'POST'
            ? await handleSelfWorkerStart(agent, body, { caller, startFleetWorker: (raw, by) => handleFleetWorker(raw, by, fleet) } as Parameters<typeof handleSelfWorkerStart>[2])
            : await handleSelfWorkerWait(agent, url.pathname.split('/')[4]!, url.searchParams.get('afterSeq'), url.searchParams.get('timeoutMs'), undefined, { caller } as Parameters<typeof handleSelfWorkerWait>[5]);
          return { status: answer.status, json: answer.body };
        },
      },
    } as unknown as ToolContext;
    return async (name: string, args: Record<string, unknown>) => JSON.stringify(await DELEGATE_TOOLS.find((tool) => tool.name === name)!.run(args, ctx));
  }

  it('started with delegate_task reports through task_wait', async () => {
    const tool = delegate(conversation);
    const started = await tool('delegate_task', { task: 'Review.', model: MODEL, readOnly: true });
    expect(started).toContain('agent-pan-9-worker-1');
    const report = await tool('task_wait', { workerId: 'agent-pan-9-worker-1' });
    expect(report).toContain('The gateway answered.');
    expect(started + report).not.toContain(testKey);
    expect(seen).toMatchObject([expectedRequest]);
  });

  it('is not started for an isolated agent, because pi and ohmypi have no OS sandbox', async () => {
    const run = vi.fn<SpawnRunForWorker>();
    expect(await delegate(workAgent, run)('delegate_task', { task: 'Review.', model: MODEL, readOnly: true })).toContain('can start only a harness with an OS sandbox');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('a role', () => {
  it('asks the same address for the same model', async () => {
    configure({ acme: JSON.parse(readFileSync(join(overdeckHome, 'config.yaml'), 'utf8')).models.providers.custom.acme }, { roles: { review: { model: MODEL } } });
    const model = resolveModel('review', undefined, loadConfigSync().config);
    expect(await runLauncher('agent-pan-9-review', model, 'review')).toBe('The gateway answered.');
    expect(seen).toMatchObject([expectedRequest]);
  });
});

describe('a refusal', () => {
  const never = vi.fn<SpawnRunForWorker>();
  const refusedRun = async (options: { model?: string; harness?: string }) => {
    const { deps, err } = cli(never);
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'Review.', readOnly: true, ...options }, deps)).toBe(WORKER_EXIT.usage);
    expect(never).not.toHaveBeenCalled();
    expect(existsSync(join(overdeckHome, 'agents', 'agent-pan-9-worker-1'))).toBe(false);
    expect(err.join('\n')).not.toContain(testKey);
    return err.join('\n');
  };

  it('of a harness without gateways names the ones that have them', async () => {
    expect(await refusedRun({ model: MODEL, harness: 'claude-code' })).toContain('Claude Code cannot use a custom OpenAI-compatible gateway. Run custom:acme/vendor/nested/model on pi or ohmypi.');
  });

  it('of a gateway without a key says where to store it', async () => {
    rmSync(join(overdeckHome, 'secrets'), { recursive: true, force: true });
    const message = await refusedRun({ model: MODEL });
    expect(message).toContain('No key is stored for the custom gateway acme. Store it in Settings → Providers → Custom gateways');
    expect(message).toContain('GATEWAY_ACME_KEY');
  });

  it('of the worker role says the same without --model', async () => {
    configure({}, { roles: { worker: { model: MODEL } } });
    expect(await refusedRun({})).toContain('No custom gateway is named acme.');
  });

  it('of an unlisted model or an unusable entry names what is wrong', async () => {
    await expect(launchGateway('custom:acme/other', 'pi')).rejects.toThrow('does not list the model other');
    configure({ acme: { baseUrl: 'http://gateway.example.com/v1' } });
    await expect(launchGateway(MODEL, 'pi')).rejects.toThrow(GatewayLaunchError);
    await expect(launchGateway(MODEL, 'pi')).rejects.toThrow('baseUrl must use https://');
  });

  it('comes from every harness that cannot take a base URL', () => {
    const able = POLICY_RUNTIME_NAMES.filter((harness: RuntimeName) => canUseHarness(harness, MODEL, undefined).allowed);
    expect(able).toEqual(['pi', 'ohmypi']);
  });
});

describe('the registry entry', () => {
  const ompDir = join(home, 'omp-agent');
  beforeEach(() => { rmSync(ompDir, { recursive: true, force: true }); mkdirSync(ompDir, { recursive: true }); });

  it('names the variable the way each harness reads it, and keeps the rest of the file', () => {
    writeFileSync(join(piDir, 'models.json'), JSON.stringify({ theme: 'mine', providers: { other: { models: [] } } }), { mode: 0o600 });
    provisionGatewayModel('pi', MODEL, piDir);
    provisionGatewayModel('ohmypi', MODEL, ompDir);
    const pi = JSON.parse(readFileSync(join(piDir, 'models.json'), 'utf8'));
    const omp = JSON.parse(readFileSync(join(ompDir, 'models.json'), 'utf8'));
    expect(pi).toMatchObject({ theme: 'mine', providers: { other: { models: [] }, 'custom-acme': { apiKey: '$GATEWAY_ACME_KEY', api: 'openai-completions' } } });
    expect(omp.providers['custom-acme'].apiKey).toBe('GATEWAY_ACME_KEY');
    expect(statSync(join(piDir, 'models.json')).mode & 0o777).toBe(0o600);
    expect(qualifyPiModel(MODEL, 'pi')).toBe('custom-acme/vendor/nested/model');
  });

  it('goes to models.yml when omp has one, because omp then ignores models.json', () => {
    writeFileSync(join(ompDir, 'models.yml'), '# mine\nproviders:\n  other: { apiKey: OTHER }\n');
    provisionGatewayModel('ohmypi', MODEL, ompDir);
    const text = readFileSync(join(ompDir, 'models.yml'), 'utf8');
    expect(text).toContain('# mine');
    expect(text).toContain('other: { apiKey: OTHER }');
    expect(text).toContain('custom-acme:');
    expect(existsSync(join(ompDir, 'models.json'))).toBe(false);
  });

  it('keeps the models of earlier launches when the gateway has no list, and leaves a broken file alone', () => {
    configure({ acme: { baseUrl: 'https://gateway.example.com/v1' } });
    provisionGatewayModel('pi', 'custom:acme/one', piDir);
    provisionGatewayModel('pi', 'custom:acme/two', piDir);
    const { models } = JSON.parse(readFileSync(join(piDir, 'models.json'), 'utf8')).providers['custom-acme'];
    expect(models.map((model: { id: string }) => model.id)).toEqual(['one', 'two']);

    // The harnesses ignore letter case, so of two spellings only the started one stays.
    provisionGatewayModel('pi', 'custom:acme/One', piDir);
    const after = JSON.parse(readFileSync(join(piDir, 'models.json'), 'utf8')).providers['custom-acme'].models;
    expect(after.map((model: { id: string }) => model.id)).toEqual(['two', 'One']);

    writeFileSync(join(piDir, 'models.json'), '{ broken');
    expect(() => provisionGatewayModel('pi', 'custom:acme/one', piDir)).toThrow('Overdeck does not overwrite it');
    expect(readFileSync(join(piDir, 'models.json'), 'utf8')).toBe('{ broken');
  });
});
