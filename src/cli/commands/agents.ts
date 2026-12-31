/**
 * `pan agents list` (PAN-8207): who can be given work, by capability. The MCP tool `list_agents` reads the
 * same route, so both show the same agents. Tags are changed on the Agents page. See
 * reference/agents-directory.mdx.
 */
import type { Command } from 'commander';
import type { DelegationTarget, DelegationTargetsResponse } from '@overdeck/contracts';

import type { BotCliDeps } from './bot-shared.js';

export interface AgentsListOptions { capability: string[]; host?: string; available?: boolean; json?: boolean }

const KIND: Record<DelegationTarget['kind'], string> = { role: 'role', bot: 'bot', a2a: 'external agent' };
const REACHABLE: Record<DelegationTarget['reachability'], string> = { reachable: 'yes', connecting: 'connecting', unreachable: 'no', 'not-linked': 'no, its computer is not linked' };

export async function runAgentsList(deps: BotCliDeps, options: AgentsListOptions): Promise<number> {
  const { callBot } = await import('./bot-shared.js');
  const query = new URLSearchParams(options.capability.map((tag) => ['capability', tag]));
  if (options.host) query.set('host', options.host);
  if (options.available) query.set('available', '1');
  const response = await callBot(deps, `/api/agent-directory/targets${query.size > 0 ? `?${query}` : ''}`, { method: 'GET' });
  if (response === 1) return 1;
  const { targets } = await response.json() as DelegationTargetsResponse;
  if (options.json) {
    deps.stdout(JSON.stringify(targets, null, 2));
    return 0;
  }
  if (targets.length === 0) deps.stdout(query.size > 0 ? 'No agent that you can see fits this filter.' : 'There is no agent that you can see.');
  for (const [index, target] of targets.entries()) {
    const line = (label: string, value: string) => deps.stdout(`  ${`${label}:`.padEnd(14)}${value}`);
    if (index > 0) deps.stdout('');
    deps.stdout(`${target.name} (${KIND[target.kind]} on ${target.hostLabel})`);
    line('Id', target.id);
    if (target.description !== null) line('Description', `${target.description}${target.descriptionOrigin === 'card' ? ' (it says so itself)' : ''}`);
    line('Capabilities', target.tags.map(({ tag }) => tag).join(', ') || 'none');
    line('Reachable', REACHABLE[target.reachability]);
    line('Grant', target.grant === 'granted' ? 'yes' : 'no');
    line('Takes work', target.unavailable === null ? 'yes' : `no. ${target.unavailable}`);
  }
  return 0;
}

export function registerAgentsCommands(program: Command): void {
  const agents = program.command('agents').description('Find out who can be given work, by capability');
  agents
    .command('list')
    .description('List roles, bots and external agents with their capabilities, computer and your grant')
    .option('--capability <tag>', 'Only agents with this tag, for example mobile-qa; repeat to ask for more', (value: string, previous: string[]) => [...previous, value], [])
    .option('--host <computer>', 'Only agents on this computer or host: its name or id')
    .option('--available', 'Only agents that you can give work now')
    .option('--json', 'Print the agents as JSON')
    .action(async (options: AgentsListOptions) => {
      const { callDashboard } = await import('./dashboard-call.js');
      const code = await runAgentsList({
        callDashboard, stdout: (line) => process.stdout.write(`${line}\n`), stderr: (line) => process.stderr.write(`${line}\n`), env: process.env, cwd: process.cwd(), now: Date.now,
      }, options);
      const { exitCli } = await import('../exit.js');
      await exitCli(code);
    });
}
