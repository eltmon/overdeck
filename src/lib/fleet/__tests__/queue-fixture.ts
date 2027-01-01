/** What the tests of the waiting line share: a workspace, a spawn that starts nothing real, and an external agent on this machine. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { vi } from 'vitest';

import type { AgentState } from '../../agents/agent-state-read.js';
import { workerDir } from '../../agents/worker/ids.js';
import type { SpawnRunForWorker, StartWorkerDeps } from '../../agents/worker/start.js';
import { registerClient } from '../client-register.js';
import type { SendClientDeps, SendClientRequest } from '../client-send.js';
import type { TagEditor } from '../tags-catalog.js';

export const OPERATOR: TagEditor = { id: 'me', label: 'You', administers: true };

/** `startWorker` up to the launch, and the ids that were launched. */
export function localWorkers(home: string) {
  const workspace = join(home, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const launched: string[] = [];
  const spawnRun = vi.fn<SpawnRunForWorker>(async (_issue, _role, { agentId }) => {
    launched.push(agentId);
    writeFileSync(join(workerDir(agentId), 'state.json'), JSON.stringify({ id: agentId, issueId: 'PAN-1', role: 'worker', model: 'm', status: 'running' }));
    return { model: 'm', harness: 'codex' } as AgentState;
  });
  const reserveBudget = vi.fn<NonNullable<StartWorkerDeps['reserveBudget']>>(async () => undefined);
  const releaseBudget = vi.fn<NonNullable<StartWorkerDeps['releaseBudget']>>(async () => undefined);
  const deps: StartWorkerDeps = { spawnRun, reserveBudget, releaseBudget, resolveWorkspace: () => workspace, checkWorkerGateway: async () => undefined };
  return { deps, launched, spawnRun, reserveBudget, releaseBudget };
}

const servers: Server[] = [];

export async function closeAgents(): Promise<void> {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  })));
}

/** An external agent with one address, registered by its address and, as an `alias`, by its host. A task works until `finish`. */
export async function externalAgent({ alias = false } = {}) {
  const sent: string[] = [];
  const ended = new Set<string>();
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += String(chunk); });
    req.on('end', () => {
      const reply = (body: unknown) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (req.url!.endsWith('agent-card.json')) return reply({ name: 'r', supportedInterfaces: [{ url: `${origin}/work`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }] });
      if (req.url!.endsWith('/message:send')) {
        const { message } = JSON.parse(text) as { message: { parts: Array<{ text: string }> } };
        sent.push(message.parts[0]!.text.split('\n')[0]!);
        return reply({ task: { id: `task-${sent.length}`, contextId: `ctx-${sent.length}`, status: { state: 'TASK_STATE_WORKING' } } });
      }
      const id = /task-\d+/.exec(req.url!)?.[0] ?? '';
      const state = req.url!.includes('cancel') ? 'CANCELED' : ended.has(id) ? 'COMPLETED' : 'WORKING';
      return reply({ id, contextId: 'ctx', status: { state: `TASK_STATE_${state}` }, artifacts: [{ artifactId: 'a', parts: [{ text: 'answer' }] }] });
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const register = async (cardUrl: string) => (await registerClient({ cardUrl, gateway: null, privateHost: true }, {})).agent.id;
  return { id: await register(`${origin}/work`), alias: alias ? await register(origin) : null, sent, finish: (count: number) => { ended.add(`task-${count}`); } };
}

/** The dependencies of `sendClient`, with the budget in view. */
export function clientDeps() {
  const reserveBudget = vi.fn<NonNullable<SendClientDeps['reserveBudget']>>(async () => undefined);
  const releaseBudget = vi.fn<NonNullable<SendClientDeps['releaseBudget']>>(async () => undefined);
  return { deps: { reserveBudget, releaseBudget, parentGone: async () => false } satisfies SendClientDeps, reserveBudget, releaseBudget };
}

export const asked = (agentId: string, task: string, more: Partial<SendClientRequest> = {}): SendClientRequest => ({
  agentId, task, issueId: 'PAN-1', parentId: null, knownParentId: null, caller: { kind: 'operator', id: 'me', source: 'cli' }, ...more,
});
