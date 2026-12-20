import { describe, expect, it, vi } from 'vitest';
import { checkGitHubDelegationRows } from '../doctor-github-delegation.js';

const deps = {
  repositories: ['acme/web'],
  projectRepos: () => ['Acme/Web'],
  botLogin: async () => 'overdeck-agent[bot]',
  installation: async () => ({ permissions: { issues: 'write' }, events: ['issues', 'issue_comment'] }),
};

describe('GitHub delegation readiness', () => {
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
