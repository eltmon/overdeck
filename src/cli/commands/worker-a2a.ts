/**
 * `pan worker a2a add | list | remove` (PAN-8205): the external A2A agents that
 * `pan worker run --a2a` may send work to. The dashboard keeps them, so that
 * one process writes the list and only the operator's credential changes it.
 */
import type { Command } from 'commander';

import type { A2aAgent } from '../../lib/fleet/client-transport.js';
import { exitCli } from '../exit.js';
import { callDashboard, errorText } from './dashboard-call.js';

const ROUTE = '/api/settings/a2a-agents';
/** Longer than the registration's own time limit, so its answer comes first. */
const TIMEOUT_MS = 30_000;

export interface A2aCliDeps {
  call: typeof callDashboard;
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultDeps = (): A2aCliDeps => ({
  call: callDashboard,
  env: process.env,
  stdout: (text) => { process.stdout.write(`${text}\n`); },
  stderr: (text) => { process.stderr.write(`${text}\n`); },
});

export const describeA2aAgent = (agent: A2aAgent): string =>
  `${agent.id}  ${agent.binding} ${agent.protocolVersion}  ${agent.gateway === null ? 'no key' : `gateway ${agent.gateway}`}  ${agent.endpoint}`;

/** The scope of the route is the boundary; this only stops an agent that shares the operator's account by accident. */
function refusedForAgent(deps: A2aCliDeps): boolean {
  if (!deps.env.OVERDECK_AGENT_ID?.trim() && !deps.env.OVERDECK_CONVERSATION?.trim()) return false;
  deps.stderr('Only the operator registers or removes an external agent. Ask them to run this command in their own terminal.');
  return true;
}

async function request(deps: A2aCliDeps, path: string, method: string, body?: unknown): Promise<Record<string, unknown> | null> {
  try {
    const response = await deps.call(path, { method, ...(body === undefined ? {} : { body }), signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.ok) return await response.json() as Record<string, unknown>;
    deps.stderr(await errorText(response));
  } catch (error) {
    deps.stderr(`The dashboard did not answer: ${error instanceof Error ? error.message : String(error)}. Start it with pan up.`);
  }
  return null;
}

export async function a2aAddCommand(cardUrl: string, options: { gateway?: string; privateHost?: boolean }, deps: A2aCliDeps = defaultDeps()): Promise<number> {
  if (refusedForAgent(deps)) return 1;
  const answer = await request(deps, ROUTE, 'POST', { cardUrl, ...(options.gateway ? { gateway: options.gateway } : {}), ...(options.privateHost ? { privateHost: true } : {}) });
  if (!answer) return 1;
  deps.stdout(describeA2aAgent(answer['agent'] as A2aAgent));
  if (answer['created'] === false) deps.stderr('It was registered already; nothing changed.');
  return 0;
}

export async function a2aListCommand(options: { json?: boolean }, deps: A2aCliDeps = defaultDeps()): Promise<number> {
  const answer = await request(deps, ROUTE, 'GET');
  if (!answer) return 1;
  const agents = answer['agents'] as A2aAgent[];
  if (options.json) deps.stdout(JSON.stringify(agents, null, 2));
  else if (agents.length === 0) deps.stderr('No external agents. Add one with: pan worker a2a add <card address>');
  else for (const agent of agents) deps.stdout(describeA2aAgent(agent));
  return 0;
}

export async function a2aRemoveCommand(id: string, deps: A2aCliDeps = defaultDeps()): Promise<number> {
  if (refusedForAgent(deps)) return 1;
  if (!await request(deps, `${ROUTE}?id=${encodeURIComponent(id)}`, 'DELETE')) return 1;
  deps.stdout(`Removed ${id}. The gateway and its key stay.`);
  return 0;
}

export function registerA2aCommands(worker: Command): void {
  const a2a = worker.command('a2a').description('External A2A agents that workers may be sent to (the operator registers them)');
  a2a.command('add <card-url>')
    .description('Read the agent\'s card, check that it answers, and register it')
    .option('--gateway <name>', 'Custom gateway whose key opens the agent (Settings → Providers → Custom gateways)')
    .option('--private-host', 'Allow an address on this computer or the local network')
    .action(async (cardUrl: string, options: { gateway?: string; privateHost?: boolean }) => exitCli(await a2aAddCommand(cardUrl, options)));
  a2a.command('list')
    .description('List the registered external agents')
    .option('--json', 'Print JSON')
    .action(async (options: { json?: boolean }) => exitCli(await a2aListCommand(options)));
  a2a.command('remove <id>')
    .description('Remove a registered external agent')
    .action(async (id: string) => exitCli(await a2aRemoveCommand(id)));
}
