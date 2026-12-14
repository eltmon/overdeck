/**
 * PAN-630 cli-team: `pan team whoami|members|access|audit`, read-only verbs over the dashboard routes.
 * The dashboard client is stubbed; there is no `--as` flag (D-17).
 */
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routes = vi.hoisted(() => ({ answers: new Map<string, { status: number; body: unknown }>(), calls: [] as string[] }));

vi.mock('../../../src/cli/commands/dashboard-call.js', () => ({
  callDashboard: async (path: string) => {
    routes.calls.push(path);
    const answer = routes.answers.get(path) ?? { status: 404, body: { error: 'not stubbed' } };
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } });
  },
  isDashboardUnreachable: () => false,
  errorText: async (response: Response) => {
    const body = await response.json().catch(() => null) as { error?: unknown } | null;
    return typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`;
  },
}));
vi.mock('../../../src/cli/exit.js', () => ({
  exitCli: async (code: number) => { throw new Error(`exit ${code}`); },
}));

const { registerTeamCommands, runTeamAudit, runTeamMembers, runTeamWhoami } = await import('../../../src/cli/commands/team.js');

let stdout: string[];
let stderr: string[];

beforeEach(() => {
  routes.answers.clear();
  routes.calls = [];
  stdout = [];
  stderr = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdout.push(args.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderr.push(args.join(' ')); });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pan team (PAN-630)', () => {
  // AC cli-team.ac1
  it('prints the operator and its login for whoami', async () => {
    routes.answers.set('/api/team/me', { status: 200, body: { principal: { kind: 'operator', login: 'octo-host' }, projects: [] } });
    await runTeamWhoami({});
    expect(stdout).toEqual(['operator (octo-host)']);
  });

  it('says not signed in for an operator without a login, and names a member and its org', async () => {
    routes.answers.set('/api/team/me', { status: 200, body: { principal: { kind: 'operator', login: null }, projects: [] } });
    await runTeamWhoami({});
    routes.answers.set('/api/team/me', { status: 200, body: { principal: { kind: 'member', login: 'mate', orgId: 'org-1' }, projects: [] } });
    await runTeamWhoami({});
    expect(stdout).toEqual(['operator (not signed in)', 'member mate of org-1']);
  });

  // AC cli-team.ac2
  it('prints the audit route body verbatim with --json, asking for the limit', async () => {
    const body = { entries: [
      { v: 1, seq: 4, at: '2026-12-14T00:00:04.000Z', actor: { kind: 'operator' }, action: 'access.revoked', projectKey: 'alpha', outcome: 'allowed' },
      { v: 1, seq: 3, at: '2026-12-14T00:00:03.000Z', actor: { kind: 'member', userId: 'u', login: 'mate' }, action: 'team.start', projectKey: 'alpha', outcome: 'denied', status: 403, reason: 'role-too-low' },
    ] };
    routes.answers.set('/api/projects/alpha/team/audit?limit=2', { status: 200, body });
    await runTeamAudit('alpha', { limit: '2', json: true });
    expect(stdout).toEqual([JSON.stringify(body)]);
    expect(routes.calls).toEqual(['/api/projects/alpha/team/audit?limit=2']);
  });

  it('refuses a limit outside 1..500 without calling the dashboard', async () => {
    await expect(runTeamAudit('alpha', { limit: '501' })).rejects.toThrow('exit 1');
    expect(routes.calls).toEqual([]);
  });

  // AC cli-team.ac3
  it('prints the route error and exits 1 for an unknown project', async () => {
    routes.answers.set('/api/projects/missing/team', { status: 404, body: { error: 'Project not found' } });
    await expect(runTeamMembers('missing', {})).rejects.toThrow('exit 1');
    expect(stderr.join('\n')).toContain('Project not found');
  });

  it('prints each member with its effective access for the project', async () => {
    routes.answers.set('/api/projects/alpha/team', { status: 200, body: {
      state: 'shared',
      project: { projectId: 'p-alpha', name: 'alpha' },
      members: [
        { userId: 'u1', githubLogin: 'mate', orgRole: 'member', access: [{ scope: 'instance', projectId: null, role: 'viewer' }, { scope: 'project', projectId: 'p-alpha', role: 'editor' }] },
        { userId: 'u2', githubLogin: null, orgRole: 'owner', access: [] },
      ],
    } });
    await runTeamMembers('alpha', {});
    expect(stdout[1]).toMatch(/^mate\s+member\s+editor$/);
    expect(stdout[2]).toMatch(/^u2\s+owner\s+-$/);
  });

  // AC cli-team.ac4
  it('rejects --as as an unknown option', async () => {
    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => undefined, writeOut: () => undefined });
    registerTeamCommands(program);
    await expect(program.parseAsync(['node', 'pan', 'team', '--as', 'bob', 'whoami'])).rejects.toMatchObject({ code: 'commander.unknownOption' });
    expect(routes.calls).toEqual([]);
  });
});
