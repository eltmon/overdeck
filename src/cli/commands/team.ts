/**
 * `pan team` — read who can reach this dashboard's shared projects (PAN-630 D-16).
 *
 *   pan team whoami [--json]
 *   pan team members <project> [--json]
 *   pan team access <project> [--json]
 *   pan team audit <project> [--limit <n>] [--json]
 *
 * Every verb is read-only: it calls the running dashboard with this machine's
 * internal token and prints what the route answers (`--json` prints the body
 * verbatim). Granting or revoking dashboard access needs the operator's browser
 * session (the Team section), which the CLI does not hold. There is no `--as`
 * flag: the principal comes only from the credential (FR-2, D-17).
 *
 * `src/cli/index.ts` registers this group at startup, so it imports only
 * Commander types and chalk statically; the dashboard client loads in each handler.
 */
import chalk from 'chalk';
import type { Command } from 'commander';

const NOT_RUNNING = 'The dashboard is not running. Start it with `pan up`.';
const ROLE_RANK: Record<string, number> = { viewer: 1, editor: 2, owner: 3 };

async function fail(message: string): Promise<never> {
  console.error(chalk.red(message));
  const { exitCli } = await import('../exit.js');
  return exitCli(1);
}

/** GET a dashboard route; a non-2xx answer prints the route's error and exits 1. */
async function getRoute(path: string): Promise<unknown> {
  const { callDashboard, errorText, isDashboardUnreachable } = await import('./dashboard-call.js');
  let response: Response;
  try {
    response = await callDashboard(path, { method: 'GET' });
  } catch (error) {
    if (isDashboardUnreachable(error)) return fail(NOT_RUNNING);
    throw error;
  }
  if (!response.ok) return fail(await errorText(response));
  return response.json();
}

function projectPath(project: string, suffix: string): string {
  return `/api/projects/${encodeURIComponent(project)}/team${suffix}`;
}

function table(header: string[], rows: string[][]): void {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  console.log(chalk.bold(line(header)));
  for (const row of rows) console.log(line(row));
}

interface MeBody {
  principal: { kind: 'operator'; login: string | null } | { kind: 'member'; login: string; orgId: string };
  projects: Array<{ projectKey: string; name: string; role: string }>;
}

export async function runTeamWhoami(options: { json?: boolean }): Promise<void> {
  const body = await getRoute('/api/team/me') as MeBody;
  if (options.json) {
    console.log(JSON.stringify(body));
    return;
  }
  const { principal } = body;
  console.log(principal.kind === 'operator' ? `operator (${principal.login ?? 'not signed in'})` : `member ${principal.login} of ${principal.orgId}`);
}

interface TeamViewBody {
  state: string;
  project?: { projectId: string; name: string };
  members?: Array<{ userId: string; githubLogin: string | null; orgRole: string; access: Array<{ scope: string; projectId: string | null; role: string }> }>;
}

export async function runTeamMembers(project: string, options: { json?: boolean }): Promise<void> {
  const body = await getRoute(projectPath(project, '')) as TeamViewBody;
  if (options.json) {
    console.log(JSON.stringify(body));
    return;
  }
  if (body.state !== 'shared' || !body.members) {
    console.log(`Project ${project} is not shared with a team (${body.state}).`);
    return;
  }
  const projectId = body.project?.projectId ?? null;
  const rows = body.members.map((m) => {
    // Effective access: the higher of the instance row and this project's row (PAN-2608).
    const roles = m.access.filter((a) => a.scope === 'instance' || a.projectId === projectId).map((a) => a.role);
    const access = roles.sort((a, b) => (ROLE_RANK[b] ?? 0) - (ROLE_RANK[a] ?? 0))[0] ?? '-';
    return [m.githubLogin ?? m.userId, m.orgRole, access];
  });
  table(['LOGIN', 'ORG ROLE', 'ACCESS'], rows);
}

interface AccessBody {
  credentials: Array<{ tokenId: string; userId: string; login: string; createdAt: string; lastUsedAt: string | null; activeWork: Array<{ issueId: string; agentId: string }> }>;
}

export async function runTeamAccess(project: string, options: { json?: boolean }): Promise<void> {
  const body = await getRoute(projectPath(project, '/dashboard-access')) as AccessBody;
  if (options.json) {
    console.log(JSON.stringify(body));
    return;
  }
  if (body.credentials.length === 0) {
    console.log('No teammate has dashboard access yet. Give it from the Team section of the dashboard.');
    return;
  }
  table(['LOGIN', 'TOKEN ID', 'CREATED', 'LAST USED', 'ACTIVE WORK'], body.credentials.map((c) => [
    c.login, c.tokenId, c.createdAt, c.lastUsedAt ?? '-', c.activeWork.map((w) => w.issueId).join(',') || '-',
  ]));
}

interface AuditBody {
  entries: Array<{ seq: number; at: string; actor: { kind: string; login?: string }; action: string; outcome: string; status?: number; reason?: string }>;
}

export async function runTeamAudit(project: string, options: { limit?: string; json?: boolean }): Promise<void> {
  let query = '';
  if (options.limit !== undefined) {
    const limit = Number(options.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return fail('--limit must be a whole number from 1 to 500.');
    query = `?limit=${limit}`;
  }
  const body = await getRoute(projectPath(project, `/audit${query}`)) as AuditBody;
  if (options.json) {
    console.log(JSON.stringify(body));
    return;
  }
  if (body.entries.length === 0) {
    console.log('The access log is empty.');
    return;
  }
  table(['#', 'TIME', 'ACTOR', 'ACTION', 'OUTCOME'], body.entries.map((e) => [
    String(e.seq),
    e.at,
    e.actor.kind === 'member' ? e.actor.login ?? 'member' : e.actor.kind,
    e.action,
    `${e.outcome}${e.status ? ` ${e.status}` : ''}${e.reason ? ` (${e.reason})` : ''}`,
  ]));
}

export function registerTeamCommands(program: Command): void {
  const team = program
    .command('team')
    .description("Read who can reach this dashboard's shared projects (grant and revoke in the dashboard's Team section)");
  team
    .command('whoami')
    .description('Print who this machine acts as on its own dashboard')
    .option('--json', 'Print the route body as JSON')
    .action((options: { json?: boolean }) => runTeamWhoami(options));
  team
    .command('members <project>')
    .description("List a shared project's team members with their org role and access")
    .option('--json', 'Print the route body as JSON')
    .action((project: string, options: { json?: boolean }) => runTeamMembers(project, options));
  team
    .command('access <project>')
    .description('List the teammates who hold dashboard access to a shared project')
    .option('--json', 'Print the route body as JSON')
    .action((project: string, options: { json?: boolean }) => runTeamAccess(project, options));
  team
    .command('audit <project>')
    .description("Print a shared project's access log, newest first")
    .option('--limit <n>', 'How many entries, 1 to 500 (default 100)')
    .option('--json', 'Print the route body as JSON')
    .action((project: string, options: { limit?: string; json?: boolean }) => runTeamAudit(project, options));
}
