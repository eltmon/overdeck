/**
 * `pan browser ports` and `pan browser open-url` (PAN-6047 WI-21).
 *
 * `ports [--issue <id> | --conversation <name> | --all] [--json]` lists dev servers from
 * `GET /api/browser/dev-servers` as `PORT  MACHINE  STATUS  OWNER  PROCESS  URL`. An agent's
 * identity reaches the route like the other agent verbs (its token, or
 * `x-overdeck-browser-agent` from `OVERDECK_AGENT_ID`), so an agent sees its own owner's servers.
 * `open-url <url>` opens a visible new tab in the caller's owner (`POST /api/browser/agent/open`
 * with `reuse: false, show: true`) and prints its id: Orca's open-url, as an agent verb.
 */
import type { Command } from 'commander';

import { browserRequest } from './browser-request.js';

interface DevServerRow {
  readonly port: number;
  readonly label: string;
  readonly url: string;
  readonly labelUrl?: string;
  readonly status: string;
  readonly owner: { readonly kind: string; readonly issueId?: string; readonly name?: string } | null;
  readonly machine: { readonly label: string } | null;
  readonly processName: string | null;
}

interface DevServerListing {
  readonly servers?: readonly DevServerRow[];
  readonly discovery?: string;
  readonly message?: string;
  readonly unreachable?: ReadonlyArray<{ readonly label: string }>;
}

const ownerText = (owner: DevServerRow['owner']): string =>
  owner === null ? '-' : owner.kind === 'issue' ? (owner.issueId ?? '-') : owner.kind === 'conversation' ? (owner.name ?? '-') : owner.kind;

/** The listing as aligned columns, then a line for discovery off or unsupported and each unreachable machine. */
export function formatDevServers(listing: DevServerListing): string {
  const header = ['PORT', 'MACHINE', 'STATUS', 'OWNER', 'PROCESS', 'URL'];
  const rows = (listing.servers ?? []).map((server) => [
    String(server.port),
    server.machine?.label ?? 'this machine',
    server.status,
    ownerText(server.owner),
    server.processName ?? server.label ?? '-',
    server.labelUrl ?? server.url,
  ]);
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column]!.length)));
  const line = (cells: readonly string[]) => cells.map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column]!))).join('  ');
  const lines = [line(header), ...rows.map(line)];
  if (rows.length === 0) lines.push('No dev servers.');
  if ((listing.discovery === 'off' || listing.discovery === 'unsupported') && listing.message) lines.push(listing.message);
  for (const machine of listing.unreachable ?? []) lines.push(`${machine.label} did not answer.`);
  return lines.join('\n');
}

export async function listPorts(flags: { readonly issue?: string; readonly conversation?: string; readonly all?: boolean; readonly json?: boolean }): Promise<void> {
  const chosen = [flags.issue, flags.conversation, flags.all ? 'all' : undefined].filter((value) => value !== undefined);
  if (chosen.length > 1) {
    console.error('Give at most one of --issue, --conversation and --all.');
    process.exitCode = 1;
    return;
  }
  const query = flags.issue
    ? `?issue=${encodeURIComponent(flags.issue)}`
    : flags.conversation
      ? `?conversation=${encodeURIComponent(flags.conversation)}`
      : flags.all
        ? '?all=1'
        : '';
  const answer = await browserRequest(`/api/browser/dev-servers${query}`, { method: 'GET' });
  if (!answer) return;
  console.log(flags.json ? JSON.stringify(answer.body, null, 2) : formatDevServers((answer.body ?? {}) as DevServerListing));
}

export async function openUrl(url: string, flags: { readonly json?: boolean }): Promise<void> {
  const answer = await browserRequest('/api/browser/agent/open', { method: 'POST', body: { url, reuse: false, show: true } });
  if (!answer) return;
  const body = (answer.body ?? {}) as { tabId?: unknown };
  console.log(flags.json ? JSON.stringify(answer.body, null, 2) : String(body.tabId ?? ''));
}

export function registerBrowserDevServerCommands(browser: Command): void {
  browser
    .command('ports')
    .description('List dev servers: this machine and linked machines (default: your issue or conversation; the operator sees all)')
    .option('--issue <id>', "An issue's dev servers")
    .option('--conversation <name>', "A conversation's dev servers")
    .option('--all', 'Every dev server (operator only)')
    .option('--json', 'Print the listing as JSON')
    .action((flags: { issue?: string; conversation?: string; all?: boolean; json?: boolean }) => listPorts(flags));

  browser
    .command('open-url <url>')
    .description('Open a URL in a new visible tab of your issue or conversation and print its id')
    .option('--json', 'Print the answer as JSON')
    .action((url: string, flags: { json?: boolean }) => openUrl(url, flags));
}
