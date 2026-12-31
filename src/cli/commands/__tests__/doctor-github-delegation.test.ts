import { describe, expect, it, vi } from 'vitest';
import { askDashboard, checkGitHubDelegationRows, issuesRepositoryName, testDelivery } from '../doctor-github-delegation.js';

const deps = {
  repositories: ['acme/web'],
  projectRepos: () => ['Acme/Web'],
  botLogin: async () => 'overdeck-agent[bot]',
  installation: async () => ({ permissions: { issues: 'write' }, events: ['issues', 'issue_comment'] }),
  ask: async () => ({ kind: 'accepted' as const }),
};

const READY = 'The project and GitHub App are ready for issue delegation.';
const NOT_ASKED = `${READY} The dashboard was not asked whether it accepts the webhooks.`;

describe('GitHub delegation readiness', () => {
  it('wants the repository of the tickets, not of the code (PAN-8020)', async () => {
    const project = { name: 'App', path: '/app', issue_prefix: 'ABC', github_repo: 'acme/code' };
    expect(issuesRepositoryName(project)).toBe('acme/code');
    expect(issuesRepositoryName({ ...project, issues_repo: 'acme/tickets' })).toBe('acme/tickets');
    expect(issuesRepositoryName({ ...project, issues_repo: 'nonsense' })).toBe('');
    const [row] = await checkGitHubDelegationRows({ ...deps, projectRepos: () => ['acme/tickets'] });
    expect(row).toMatchObject({ status: 'warn', message: 'No project has its tickets in this repository' });
  });

  it('does no lookup when off', async () => {
    const botLogin = vi.fn();
    const installation = vi.fn();
    expect(await checkGitHubDelegationRows({ repositories: [], botLogin, installation })).toEqual([]);
    expect(botLogin).not.toHaveBeenCalled();
    expect(installation).not.toHaveBeenCalled();
  });

  it('names every missing grant and the settings page', async () => {
    const [row] = await checkGitHubDelegationRows({
      ...deps, installation: async () => ({ permissions: { issues: 'read' }, events: ['issues'] }),
    });
    expect(row).toMatchObject({ status: 'warn', name: 'GitHub delegation: acme/web' });
    expect(row!.message).toContain('issues: write');
    expect(row!.message).toContain('issue_comment');
    expect(row!.fix).toContain('https://github.com/settings/apps/overdeck-agent/permissions');
    expect(row!.fix).toContain('approve the new permissions');
  });

  it('keeps the exact wording for a missing issues permission and event', async () => {
    const [row] = await checkGitHubDelegationRows({
      ...deps, installation: async () => ({ permissions: {}, events: ['issues'] }),
    });
    expect(row).toEqual({
      name: 'GitHub delegation: acme/web',
      status: 'warn',
      message: 'Missing issues: write permission. Missing events: issue_comment',
      fix: 'Open https://github.com/settings/apps/overdeck-agent/permissions, set Issues to Read and write, subscribe to Issues and Issue comment, then approve the new permissions on the installation.',
    });
  });

  it('checks each project and continues past a failed lookup without printing the error body', async () => {
    const rows = await checkGitHubDelegationRows({
      ...deps, repositories: ['acme/api', 'acme/web'],
      installation: async (_owner, repo) => {
        if (repo === 'api') throw new Error('private response');
        return deps.installation();
      },
    });
    expect(rows).toMatchObject([{ status: 'warn' }, { name: 'GitHub delegation: acme/web', status: 'ok' }]);
    expect(rows[0]!.message).toMatch(/No project.*Could not read/);
    expect(JSON.stringify(rows)).not.toContain('private response');
  });

  it('distinguishes a missing App from a missing installation', async () => {
    const missing = await checkGitHubDelegationRows({ ...deps, botLogin: async () => null });
    expect(missing[0]?.message).toContain('not configured');
    const uninstalled = await checkGitHubDelegationRows({ ...deps, installation: async () => null });
    expect(uninstalled[0]?.message).toContain('not installed');
  });
});

describe('whether the running dashboard accepts the webhooks (PAN-7792)', () => {
  const SECRET = 'hook-secret-for-the-test';
  const readSecret = async () => SECRET;
  const answering = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
  const rowFor = async (options: Parameters<typeof askDashboard>[1]) =>
    (await checkGitHubDelegationRows({ ...deps, ask: (repository) => askDashboard(repository, options) }))[0]!;

  it('sends the built delivery unchanged to the webhook route', async () => {
    const fetch = answering(200, { received: true, stale: true });

    expect(await rowFor({ fetch, readSecret })).toEqual({ name: 'GitHub delegation: acme/web', status: 'ok', message: READY });
    expect(fetch.mock.calls).toEqual([['/api/webhooks/github', {
      method: 'POST', ...testDelivery('acme/web', SECRET), signal: expect.any(AbortSignal),
    }]]);
  });

  it('warns with the status and the error when the dashboard refuses the repository', async () => {
    expect(await rowFor({ fetch: answering(403, { error: 'Repository not allowed' }), readSecret })).toEqual({
      name: 'GitHub delegation: acme/web',
      status: 'warn',
      message: "The running dashboard refuses this repository's webhooks (HTTP 403: Repository not allowed)",
      fix: 'Restart the dashboard with pan restart, then run pan doctor again.',
    });
  });

  it('warns with the status alone when the answer names no error', async () => {
    const row = await rowFor({ fetch: vi.fn(async () => new Response('Bad Gateway', { status: 502 })), readSecret });
    expect(row.message).toBe("The running dashboard refuses this repository's webhooks (HTTP 502)");
  });

  it('warns when this machine has no webhook secret, and asks nothing', async () => {
    const fetch = vi.fn();

    expect(await rowFor({ fetch, readSecret: async () => null })).toEqual({
      name: 'GitHub delegation: acme/web',
      status: 'warn',
      message: 'The GitHub App has no webhook secret on this machine',
      fix: 'Run pan github connect to set it up, or pan github status to check it.',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['the dashboard does not answer', { fetch: vi.fn(async () => { throw new Error('connect ECONNREFUSED'); }), readSecret }],
    ['the secret cannot be read', { fetch: vi.fn(), readSecret: async () => { throw new Error('EACCES'); } }],
  ])('stays ok and says it did not ask when %s', async (_name, options) => {
    expect(await rowFor(options)).toEqual({ name: 'GitHub delegation: acme/web', status: 'ok', message: NOT_ASKED });
  });

  it('gives up after 3 seconds', async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn((_path: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
      }));
      let settled = false;
      const row = rowFor({ fetch, readSecret }).finally(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(2_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await row).message).toBe(NOT_ASKED);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never puts the secret or the signature into a row', async () => {
    const signature = testDelivery('acme/web', SECRET).headers['x-hub-signature-256']!;
    const rows = [
      await rowFor({ fetch: answering(401, { error: 'Invalid signature' }), readSecret }),
      await rowFor({ fetch: vi.fn(async () => { throw new Error(`${SECRET} ${signature}`); }), readSecret }),
    ];

    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(JSON.stringify(rows)).not.toContain(signature.slice('sha256='.length));
  });

  it('asks only about a repository without another problem', async () => {
    const ask = vi.fn(deps.ask);
    await checkGitHubDelegationRows({ ...deps, ask, repositories: ['acme/api', 'acme/web'] });

    expect(ask.mock.calls).toEqual([['acme/web']]);
  });
});
