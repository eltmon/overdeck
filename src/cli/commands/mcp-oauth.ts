/**
 * `pan mcp oauth` — manage OAuth sign-ins to `/mcp` (PAN-4945 D-13). See
 * configuration/mcp.mdx.
 *
 * Every verb calls the root-only `/api/mcp-oauth/*` routes through
 * `callDashboard` with this machine's internal token; the CLI never touches
 * `mcp-oauth.json` itself. `issue` prints the two tokens once, for clients
 * that cannot open a browser. `pending`, `approve` and `deny` let the operator
 * finish a browser sign-in without the dashboard approval card.
 *
 * `src/cli/index.ts` registers this module at startup through `mcp.ts`, so it
 * imports only types statically. Everything else loads inside the call.
 */
import type { Command } from 'commander';

export interface McpOAuthCliDeps {
  callDashboard(path: string, init: { method: string; body?: unknown }): Promise<Response>;
  stdout(line: string): void;
  stderr(line: string): void;
}

interface ApprovalRow { id: string; clientName: string; redirectHost: string; requestedLevel: string; expiresAt: string; ingress?: string | null; clientIp?: string; fromThisMachine?: boolean }
interface SignInRow { familyId: string; clientName: string; level: string; lastUsedAt: string | null; refreshExpiresAt: string }

const NOT_RUNNING = 'The dashboard is not running. Start it with pan up.';
const LEVEL_HINT = 'The level must be one of read, message, operate, approve.';

/** Call the dashboard; on failure print the reason and return exit code 1. */
async function call(deps: McpOAuthCliDeps, path: string, init: { method: string; body?: unknown }, notFound?: string): Promise<Response | 1> {
  const { errorText, isDashboardUnreachable } = await import('./dashboard-call.js');
  let response: Response;
  try {
    response = await deps.callDashboard(path, init);
  } catch (error) {
    if (!isDashboardUnreachable(error)) throw error;
    deps.stderr(NOT_RUNNING);
    return 1;
  }
  if (response.ok) return response;
  deps.stderr(response.status === 404 && notFound !== undefined ? notFound : await errorText(response));
  return 1;
}

async function isLevel(level: string | undefined): Promise<boolean> {
  const { isOAuthLevel } = await import('../../lib/mcp/oauth-flow.js');
  return isOAuthLevel(level);
}

function when(value: string): string {
  return new Date(value).toLocaleString();
}

/** How a sign-in reached the dashboard, for the pending list (PAN-6231, PAN-6283). */
function originText(row: ApprovalRow): string {
  const where = row.ingress === 'funnel' ? 'Tailscale Funnel'
    : row.ingress === 'relay' ? 'overdeck.ai relay'
    : row.ingress === 'gateway' ? 'shared address'
    // PAN-6283: "this machine" needs proof; an unproven direct caller is "another device".
    : row.fromThisMachine === true ? 'this machine' : 'another device';
  return row.clientIp && row.clientIp !== 'unknown' ? `${where} (${row.clientIp})` : where;
}

export async function runMcpOAuthIssue(deps: McpOAuthCliDeps, options: { name: string; level: string }): Promise<number> {
  if (!(await isLevel(options.level))) {
    deps.stderr(LEVEL_HINT);
    return 1;
  }
  const response = await call(deps, '/api/mcp-oauth/issue', { method: 'POST', body: { name: options.name, level: options.level } });
  if (response === 1) return 1;
  const body = await response.json() as { clientId: string; familyId: string; level: string; access_token: string; refresh_token: string };
  deps.stdout(`Client id:     ${body.clientId}`);
  deps.stdout(`Sign-in id:    ${body.familyId}`);
  deps.stdout(`Level:         ${body.level}`);
  deps.stdout(`Access token:  ${body.access_token}`);
  deps.stdout(`Refresh token: ${body.refresh_token}`);
  deps.stdout('These tokens are shown once. Store them in your client now.');
  return 0;
}

export async function runMcpOAuthList(deps: McpOAuthCliDeps): Promise<number> {
  const response = await call(deps, '/api/mcp-oauth/sign-ins', { method: 'GET' });
  if (response === 1) return 1;
  const { signIns } = await response.json() as { signIns: SignInRow[] };
  if (signIns.length === 0) deps.stdout('No MCP sign-ins.');
  for (const row of signIns) {
    deps.stdout(`${row.familyId}  ${row.level}  ${row.clientName}  last used ${row.lastUsedAt ? when(row.lastUsedAt) : 'never'}  refresh expires ${row.refreshExpiresAt.slice(0, 10)}`);
  }
  return 0;
}

export async function runMcpOAuthRevoke(deps: McpOAuthCliDeps, familyId: string): Promise<number> {
  const response = await call(deps, `/api/mcp-oauth/sign-ins/${encodeURIComponent(familyId)}`, { method: 'DELETE' }, `No active sign-in ${familyId}.`);
  if (response === 1) return 1;
  deps.stdout(`Revoked sign-in ${familyId}.`);
  return 0;
}

async function listApprovals(deps: McpOAuthCliDeps): Promise<ApprovalRow[] | 1> {
  const response = await call(deps, '/api/mcp-oauth/approvals', { method: 'GET' });
  if (response === 1) return 1;
  return (await response.json() as { approvals: ApprovalRow[] }).approvals;
}

export async function runMcpOAuthPending(deps: McpOAuthCliDeps): Promise<number> {
  const approvals = await listApprovals(deps);
  if (approvals === 1) return 1;
  if (approvals.length === 0) deps.stdout('No sign-ins are waiting.');
  const { mcpClientLabel } = await import('@overdeck/contracts');
  // PAN-6231: the list never carries the code; the operator reads it off the client's sign-in page.
  for (const row of approvals) {
    deps.stdout(`${row.id}  ${mcpClientLabel(row.clientName)}  → ${row.redirectHost}  from ${originText(row)}  wants ${row.requestedLevel}  expires ${when(row.expiresAt)}`);
  }
  if (approvals.length > 0) deps.stdout("Approve with: pan mcp oauth approve <id> --code <code from the client's page> --level read");
  return 0;
}

/** Find a pending sign-in by its id, or a unique prefix of it. */
function findById(approvals: ApprovalRow[], id: string): ApprovalRow | 'none' | 'ambiguous' {
  const exact = approvals.find((row) => row.id === id);
  if (exact) return exact;
  const matches = approvals.filter((row) => row.id.startsWith(id));
  return matches.length === 1 ? matches[0]! : matches.length === 0 ? 'none' : 'ambiguous';
}

export async function runMcpOAuthDecide(
  deps: McpOAuthCliDeps,
  id: string,
  decision: 'approve' | 'deny',
  level?: string,
  /** PAN-6231: the code shown on the client's sign-in page; required to approve. */
  code?: string,
): Promise<number> {
  if (decision === 'approve' && !(await isLevel(level))) {
    deps.stderr(LEVEL_HINT);
    return 1;
  }
  if (decision === 'approve' && (code === undefined || code.trim() === '')) {
    deps.stderr("Approve needs the code shown on the client's sign-in page: pan mcp oauth approve <id> --code <code> --level <level>.");
    return 1;
  }
  const approvals = await listApprovals(deps);
  if (approvals === 1) return 1;
  const match = findById(approvals, id);
  if (match === 'none') {
    deps.stderr(`No waiting sign-in has id ${id}. Run: pan mcp oauth pending`);
    return 1;
  }
  if (match === 'ambiguous') {
    deps.stderr(`More than one waiting sign-in id starts with ${id}; use a longer id.`);
    return 1;
  }
  const body = decision === 'approve' ? { decision, level, code } : { decision };
  const response = await call(deps, `/api/mcp-oauth/approvals/${encodeURIComponent(match.id)}`, { method: 'POST', body });
  if (response === 1) return 1;
  deps.stdout(decision === 'approve'
    ? `Approved sign-in for ${match.clientName} at level ${level}.`
    : `Denied sign-in for ${match.clientName}.`);
  return 0;
}

async function runWith(run: (deps: McpOAuthCliDeps) => Promise<number>): Promise<void> {
  const { callDashboard } = await import('./dashboard-call.js');
  const code = await run({
    callDashboard,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
  });
  const { exitCli } = await import('../exit.js');
  await exitCli(code);
}

export function registerMcpOAuthCommands(mcp: Command): void {
  const oauth = mcp.command('oauth').description('Manage OAuth sign-ins to /mcp (see configuration/mcp.mdx)');
  oauth
    .command('issue')
    .description('Create a sign-in for a client that cannot open a browser; prints its tokens once')
    .requiredOption('--name <name>', 'Name shown in the sign-in list')
    .requiredOption('--level <level>', 'Access level: read, message, operate or approve')
    .action((options: { name: string; level: string }) => runWith((deps) => runMcpOAuthIssue(deps, options)));
  oauth
    .command('list')
    .description('List active OAuth sign-ins')
    .action(() => runWith(runMcpOAuthList));
  oauth
    .command('revoke <familyId>')
    .description('End one OAuth sign-in')
    .action((familyId: string) => runWith((deps) => runMcpOAuthRevoke(deps, familyId)));
  oauth
    .command('pending')
    .description('List sign-ins waiting for your approval')
    .action(() => runWith(runMcpOAuthPending));
  oauth
    .command('approve <id>')
    .description('Approve a waiting sign-in (see its id with `pending`); needs the code shown on the client page')
    .requiredOption('--level <level>', 'Access level: read, message, operate or approve')
    .requiredOption('--code <code>', "The code shown on the client's own sign-in page")
    .action((id: string, options: { level: string; code: string }) => runWith((deps) => runMcpOAuthDecide(deps, id, 'approve', options.level, options.code)));
  oauth
    .command('deny <id>')
    .description('Deny a waiting sign-in (see its id with `pending`)')
    .action((id: string) => runWith((deps) => runMcpOAuthDecide(deps, id, 'deny')));
}
