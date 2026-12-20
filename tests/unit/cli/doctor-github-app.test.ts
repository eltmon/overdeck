import type { GitHubAppCheck, GitHubAppMissing } from '@overdeck/contracts';
import { describe, expect, it, vi } from 'vitest';
import { checkGitHubAppRows } from '../../../src/cli/commands/doctor-github-app.js';

const permissionsUrl = 'https://github.com/settings/apps/overdeck-octo/permissions';
const row = (kind: 'permission' | 'event', label: string, tier: 'required' | 'optional' = 'required'): GitHubAppMissing => ({
  kind, name: label.toLowerCase(), label, access: kind === 'event' ? null : 'write', tier, reason: 'A reason.', current: null,
});
const installation = (account: string, missing: GitHubAppMissing[] = []) => ({ id: '1', account, missing, reviewUrl: `https://github.com/settings/installations/${account}` });
const check = (over: Partial<GitHubAppCheck>): GitHubAppCheck => ({
  checkedAt: '2026-12-20T00:00:00.000Z', slug: 'overdeck-octo', permissionsUrl, missing: [], installations: [], error: null, ...over,
});
const connected = (over: Partial<GitHubAppCheck>) => checkGitHubAppRows({ readState: async () => 'connected', check: async () => check(over) });

describe('the GitHub App row of pan doctor', () => {
  it('is ok without an App, names the gh login and asks GitHub nothing', async () => {
    const ask = vi.fn();
    expect(await checkGitHubAppRows({ readState: async () => 'none', check: ask })).toEqual([{
      name: 'GitHub App', status: 'ok', message: 'Not connected (optional). Overdeck uses your gh login.', fix: 'pan github connect',
    }]);
    expect(ask).not.toHaveBeenCalled();
  });

  it('names the missing file', async () => {
    const [result] = await checkGitHubAppRows({ readState: async () => 'incomplete', readMissingFile: async () => 'private-key.pem' });
    expect(result).toMatchObject({ status: 'warn', message: expect.stringContaining('private-key.pem is missing') });
  });

  it('links to the install page of an App that is not installed', async () => {
    const created = (slug: string | null) => checkGitHubAppRows({ readState: async () => 'created', readSlug: async () => slug });
    expect((await created('overdeck-octo'))[0]).toMatchObject({
      status: 'warn', message: 'Created but not installed on any repository', fix: expect.stringContaining('https://github.com/apps/overdeck-octo/installations/new'),
    });
    expect((await created(null))[0]!.fix).toContain('https://github.com/settings/apps');
  });

  it('doctor-optional.ac2: is ok for a complete App', async () => {
    expect(await connected({ installations: [installation('octo'), installation('acme')] })).toEqual([{
      name: 'GitHub App', status: 'ok', message: 'overdeck-octo, 2 installations, all required permissions and events',
    }]);
  });

  it('doctor-optional.ac1: is ok with no fix when only optional rows are missing, naming them with their account', async () => {
    const result = await connected({
      optionalMissing: [row('permission', 'Checks', 'optional')],
      installations: [{ ...installation('octo'), optionalMissing: [row('event', 'Push', 'optional')] }, installation('acme')],
    });
    expect(result).toEqual([{
      name: 'GitHub App', status: 'ok',
      message: 'overdeck-octo, 2 installations, all required permissions and events. '
        + 'Optional, not granted: Checks (read and write). Optional, not accepted by octo: Push event',
    }]);
  });

  it('review-fix: appends optional information even when a required row is also missing', async () => {
    const result = await connected({
      missing: [row('permission', 'Issues')],
      optionalMissing: [row('permission', 'Checks', 'optional')],
    });
    expect(result).toEqual([{
      name: 'GitHub App', status: 'warn',
      message: 'Missing: Issues. Optional, not granted: Checks (read and write)',
      fix: `Open ${permissionsUrl}`,
    }]);
  });

  it('review-fix: names each installation apart, with no duplicate optional rows across them', async () => {
    const result = await connected({
      installations: [
        { ...installation('octo'), optionalMissing: [row('permission', 'Issues', 'optional')] },
        { ...installation('acme'), optionalMissing: [row('permission', 'Issues', 'optional')] },
      ],
    });
    expect(result[0]!.message).toBe(
      'overdeck-octo, 2 installations, all required permissions and events. '
      + 'Optional, not accepted by octo: Issues (read and write). Optional, not accepted by acme: Issues (read and write)',
    );
  });

  it('doctor-optional.ac3: a missing required row still warns, names it and links to each page', async () => {
    const [result] = await connected({
      missing: [row('permission', 'Issues'), row('event', 'Workflow run')],
      installations: [installation('octo'), installation('acme', [row('permission', 'Checks')])],
    });
    expect(result).toEqual({
      name: 'GitHub App',
      status: 'warn',
      message: 'Missing: Issues, Workflow run event. Not accepted by acme: Checks',
      fix: `Open ${permissionsUrl}. Accept at https://github.com/settings/installations/acme`,
    });
  });

  it('shows why a read failed', async () => {
    expect(await connected({ error: 'GitHub refused this App\'s key (401).' })).toMatchObject([{ status: 'warn', message: 'GitHub refused this App\'s key (401).' }]);
  });

  it('answers one warning when the check throws, so doctor goes on', async () => {
    const rows = await checkGitHubAppRows({ readState: async () => { throw new Error('EACCES'); } });
    expect(rows).toMatchObject([{ name: 'GitHub App', status: 'warn', message: 'Could not check the GitHub App: EACCES' }]);
  });
});
