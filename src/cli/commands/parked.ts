/**
 * `pan parked` — the parked-population read surface (PAN-3485 phase 1).
 *
 * Prints every issue currently sitting in a parked orbit (operator gates,
 * zombie sessions, idle-running agents), oldest first, with the two sentences
 * an operator needs: why it is parked and what would release it. Reads
 * exclusively through resolveParkedPopulation() — never re-derives parking.
 */
import chalk from 'chalk';
import { Command } from 'commander';

import {
  resolveParkedPopulation,
  summarizeParked,
  type ParkedRow,
} from '../../lib/parked/resolver.js';
import { callDashboard, errorText, isDashboardUnreachable } from './dashboard-call.js';

interface ParkedOptions {
  json?: boolean;
}

function ageLabel(parkedAt: string, now: number): string {
  const ms = now - Date.parse(parkedAt);
  if (!Number.isFinite(ms) || ms < 0) return '?';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export async function runParked(options: ParkedOptions = {}): Promise<ParkedRow[]> {
  const rows = await resolveParkedPopulation();
  if (options.json) {
    console.log(JSON.stringify(rows, null, 2));
    return rows;
  }
  if (rows.length === 0) {
    console.log(chalk.green('Nothing parked — every in-flight issue has an autonomous next move.'));
    return rows;
  }
  const summary = summarizeParked(rows);
  const now = Date.now();
  console.log(chalk.bold(`Parked population: ${summary.total} issue(s) in ${rows.length} orbit(s)`));
  console.log(chalk.dim(Object.entries(summary.byOrbit).map(([orbit, count]) => `${orbit}=${count}`).join('  ')));
  console.log('');
  for (const row of rows) {
    console.log(
      `${chalk.bold(row.issueId.padEnd(10))} ${chalk.yellow(row.orbit.padEnd(16))} ${chalk.dim(`parked ${ageLabel(row.parkedAt, now)}`)}`,
    );
    console.log(`  ${chalk.dim('why:')    } ${truncate(row.parkReason, 110)}`);
    console.log(`  ${chalk.dim('release:') } ${truncate(row.unparkCondition, 110)}`);
  }
  return rows;
}

/**
 * Park or unpark through the dashboard, which decides who the caller is (PAN-8472). An agent's
 * conversation calls with the internal token, so it names itself.
 */
export async function runParkedChange(issueId: string, parked: boolean, reason?: string): Promise<boolean> {
  const id = issueId.toUpperCase();
  const agentId = process.env.OVERDECK_AGENT_ID;
  try {
    const response = await callDashboard('/api/backlog/sequence/labels', {
      method: 'POST',
      body: { issueId: id, parked, ...(reason ? { reason } : {}), ...(agentId ? { agentId } : {}) },
    });
    if (!response.ok) {
      console.error(chalk.red(await errorText(response)));
      return false;
    }
    const { note } = await response.json() as { note?: string };
    console.log(chalk.green(parked ? `${id} is parked.` : `${id} is no longer parked.`));
    if (note) console.log(chalk.dim(note));
    return true;
  } catch (error) {
    if (!isDashboardUnreachable(error)) throw error;
    console.error(chalk.red(`The dashboard does not answer, so nothing was changed. Start it with pan up, then run the command again.`));
    return false;
  }
}

export function createParkedCommand(): Command {
  const command = new Command('parked')
    .description('List every issue parked in a stall orbit (operator gates, zombie sessions, idle-running agents), oldest first, with why + release condition')
    .option('--json', 'Print the raw parked rows as JSON')
    .action(async (options: ParkedOptions) => {
      await runParked(options);
    });

  command.command('add <issueId>')
    .description('Park an issue, so that nothing picks it up')
    .requiredOption('--reason <text>', 'Why it is parked; kept in .pan/parked.md for an agent, and where a line parks it')
    .action(async (issueId: string, options: { reason: string }) => {
      if (!await runParkedChange(issueId, true, options.reason)) process.exitCode = 1;
    });

  command.command('remove <issueId>')
    .description('Unpark an issue; an agent may remove only what an agent parked')
    .action(async (issueId: string) => {
      if (!await runParkedChange(issueId, false)) process.exitCode = 1;
    });

  return command;
}
