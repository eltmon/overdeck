/**
 * `pan project home <issue[=project]...>` (PAN-7807 FR-6): list and choose the home projects of
 * tickets whose issue prefix several projects share. Asks the running dashboard and never prompts.
 */
import chalk from 'chalk';

import { exitCli } from '../exit.js';
import { listNames } from '../../lib/issue-home-record.js';
import type { SaveHomeResult, TicketHome } from '../../dashboard/server/routes/issue-homes.js';
import { callDashboard, errorText, isDashboardUnreachable } from './dashboard-call.js';
import { runOrdersCheck } from './orders-edit.js';

export interface ProjectHomeOptions {
  book?: string;
  project?: string;
  suggested?: boolean;
  json?: boolean;
}

export interface ProjectHomeDeps {
  callDashboard?: typeof callDashboard;
}

/** A save reads the branches of each project, and for a move the forge as well. */
const TIMEOUT_MS = 120_000;

/** `ACME-1` (null) and `ACME-1=monolith`, by upper-case ticket. */
function parseTickets(args: readonly string[]): Map<string, string | null> {
  const tickets = new Map<string, string | null>();
  for (const arg of args) {
    const at = arg.indexOf('=');
    const id = (at < 0 ? arg : arg.slice(0, at)).trim().toUpperCase();
    const key = at < 0 ? null : arg.slice(at + 1).trim();
    if (!id || key === '') throw new Error(`${arg} must be <issue> or <issue>=<project>, for example ACME-3=monolith.`);
    if (tickets.has(id)) throw new Error(`${id} is named twice.`);
    tickets.set(id, key);
  }
  return tickets;
}

function ticketLine(id: string, ticket: TicketHome): string {
  if (ticket.status === 'home') return `${id}  ${ticket.home}`;
  if (ticket.status === 'unclaimed') return `${id}  belongs to no registered project`;
  const { suggestion, sharers } = ticket;
  return `${id}  no home project; shared by ${listNames(sharers.map(({ key }) => key))}; ${suggestion ? `suggested: ${suggestion.key} (${suggestion.reason})` : 'no suggestion'}`;
}

/** Runs the command and returns its exit code: 1 when a ticket was refused or nothing could be asked. */
export async function runProjectHome(args: readonly string[], options: ProjectHomeOptions, deps: ProjectHomeDeps = {}): Promise<0 | 1> {
  const call = deps.callDashboard ?? callDashboard;
  try {
    const tickets = parseTickets(args);
    if (options.book) {
      const { blocks } = await runOrdersCheck(options.book, { callDashboard: call, ...(options.project ? { projectKey: options.project } : {}) });
      for (const finding of blocks) {
        if (finding.code !== 'home-missing') continue;
        for (const id of finding.issues ?? [finding.issue]) if (!tickets.has(id)) tickets.set(id, null);
      }
      if (tickets.size === 0) {
        console.log(options.json ? JSON.stringify({ tickets: {}, results: {} }, null, 2) : `Every open ticket of ${options.book} has a home project.`);
        return 0;
      }
    }
    if (tickets.size === 0) throw new Error('Name a ticket, for example ACME-3 or ACME-3=monolith, or give --book <id>.');

    const chosen = new Map([...tickets].flatMap(([id, key]) => (key === null ? [] : [[id, key] as const])));
    const asked = [...tickets.keys()].filter((id) => !chosen.has(id));
    let listed: Record<string, TicketHome> = {};
    if (asked.length > 0) {
      const response = await call(`/api/issue-homes?issues=${encodeURIComponent(asked.join(','))}`, { method: 'GET', signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) throw new Error(await errorText(response));
      listed = (await response.json() as { tickets: Record<string, TicketHome> }).tickets;
    }
    if (options.suggested) {
      for (const [id, ticket] of Object.entries(listed)) {
        if (ticket.status !== 'missing' || !ticket.suggestion) continue;
        chosen.set(id, ticket.suggestion.key);
        delete listed[id];
      }
    }

    let results: Record<string, SaveHomeResult> = {};
    if (chosen.size > 0) {
      const response = await call('/api/issue-homes', { method: 'POST', body: { homes: Object.fromEntries(chosen) }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      // 409 means that no ticket was saved; its body has the reasons.
      const body = await response.clone().json().catch(() => null) as { results?: Record<string, SaveHomeResult> } | null;
      if (!body?.results) throw new Error(await errorText(response));
      results = body.results;
    }

    if (options.json) {
      console.log(JSON.stringify({ tickets: listed, results }, null, 2));
    } else {
      for (const [id, result] of Object.entries(results)) {
        if (result.saved) console.log(chalk.green(`✓ ${id} has the home project ${result.home}`));
        else console.error(chalk.red(`✗ ${result.error}`));
      }
      for (const [id, ticket] of Object.entries(listed)) console.log(ticketLine(id, ticket));
    }
    return Object.values(results).every(({ saved }) => saved) ? 0 : 1;
  } catch (error) {
    console.error(chalk.red(isDashboardUnreachable(error)
      ? 'The dashboard is not reachable. Start it with pan up, then retry.'
      : error instanceof Error ? error.message : String(error)));
    return 1;
  }
}

export async function projectHomeCommand(args: string[], options: ProjectHomeOptions): Promise<void> {
  if (await runProjectHome(args, options) !== 0) return exitCli(1);
}
