import { GITHUB_APP_RELAY_NOTICE, type GitHubAppCheck, type GitHubAppView } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DashboardUnreachableError } from '../../../src/cli/commands/dashboard-call.js';
import { runGitHubConnect, runGitHubStatus, type GitHubCommandDeps } from '../../../src/cli/commands/github.js';
import { gitHubAppRequirements } from '../../../src/lib/github-app-check.js';

const STATE_VALUE = 'abc123state';
const START_URL = `http://localhost:3011/oauth/github-app/start?state=${STATE_VALUE}`;
const INSTALL_URL = 'https://github.com/apps/overdeck-octo/installations/new';
const NONE: GitHubAppView = {
  state: 'none', slug: null, installUrl: null, canConnect: false, blockedReason: null, owners: [],
  connect: { state: 'idle', startUrl: null, message: null, deleteUrl: null },
  requirements: gitHubAppRequirements(), check: null, missingSince: null,
};
const PENDING: GitHubAppView = { ...NONE, connect: { ...NONE.connect, state: 'pending' } };
const CREATED: GitHubAppView = { ...NONE, state: 'created', slug: 'overdeck-octo', installUrl: INSTALL_URL };
const CONNECTED: GitHubAppView = { ...CREATED, state: 'connected' };
const COMPLETE: GitHubAppCheck = {
  checkedAt: '2026-12-20T00:00:00.000Z', slug: 'overdeck-octo', permissionsUrl: 'https://github.com/settings/apps/overdeck-octo/permissions',
  missing: [], installations: [], error: null,
};

/** `views` answers each poll in turn; the last one repeats. */
function harness(views: Array<GitHubAppView | Error>, over: Partial<GitHubCommandDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Array<[string, string, unknown]> = [];
  const deps: GitHubCommandDeps = {
    call: async (method, path, body) => {
      calls.push([method, path, body]);
      if (path.endsWith('/connect')) return { status: 200, json: { startUrl: START_URL } };
      if (path.endsWith('/identities')) {
        return { status: 200, json: { owners: [{ projects: [{ name: 'Web', repo: 'octo/web', mode: 'app' }, { name: 'Old', repo: 'octo/old', mode: 'user' }] }] } };
      }
      const view = views.length > 1 ? views.shift()! : views[0]!;
      if (view instanceof Error) throw view;
      return { status: 200, json: view };
    },
    readState: async () => 'connected',
    readMissingFile: async () => null,
    readSlug: async () => 'overdeck-octo',
    check: async () => COMPLETE,
    hasBrowser: () => true,
    openBrowser: vi.fn(async () => undefined),
    chooseOptional: vi.fn(async () => null),
    stdout: (text) => { out.push(text); },
    stderr: (text) => { err.push(text); },
    ...over,
  };
  return { deps, calls, out: () => out.join('\n'), err: () => err.join('\n') };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const finish = async (code: Promise<number>) => {
  await vi.runAllTimersAsync();
  return code;
};

describe('pan github connect', () => {
  it('cli-picker.ac2: prints every row, offers the optional ones with no terminal, opens both pages in turn and ends once connected', async () => {
    const h = harness([NONE, PENDING, new Error('restarting'), CREATED, CREATED, CONNECTED]);
    expect(await finish(runGitHubConnect({}, h.deps))).toBe(0);
    for (const { reason } of gitHubAppRequirements()) expect(h.out()).toContain(reason);
    expect(h.out()).toContain('Ask for one with: pan github connect --with <id>');
    expect(h.out()).toContain('Also asks for Actions (read-only).');
    expect(h.out()).toContain(GITHUB_APP_RELAY_NOTICE);
    expect(h.out().indexOf(GITHUB_APP_RELAY_NOTICE)).toBeLessThan(h.out().indexOf(START_URL));
    expect(vi.mocked(h.deps.openBrowser).mock.calls).toEqual([[START_URL], [INSTALL_URL]]);
    expect(h.calls).toContainEqual(['POST', '/api/github/app/connect', { kind: 'user' }]);
    expect(h.out()).toContain('GitHub is connected (overdeck-octo).');
    expect(h.out()).toContain('Web (octo/web)');
    expect(h.out()).not.toContain('octo/old');
    expect(h.err()).toBe('');
    expect(h.deps.chooseOptional).toHaveBeenCalledTimes(1);
  });

  it('cli-picker.ac1: --with sends the picked rows and never asks the terminal', async () => {
    const h = harness([NONE, CONNECTED]);
    await finish(runGitHubConnect({ with: 'issues:write, issue_comment' }, h.deps));
    expect(h.calls).toContainEqual(['POST', '/api/github/app/connect', { kind: 'user', optional: ['issues:write', 'issue_comment'] }]);
    expect(h.deps.chooseOptional).not.toHaveBeenCalled();
  });

  it('cli-picker.ac3: sends the ids the terminal picks, and no optional field when it picks none', async () => {
    const picked = harness([NONE, CONNECTED], { chooseOptional: vi.fn(async () => ['workflow_run']) });
    await finish(runGitHubConnect({}, picked.deps));
    expect(picked.calls).toContainEqual(['POST', '/api/github/app/connect', { kind: 'user', optional: ['workflow_run'] }]);

    const none = harness([NONE, CONNECTED], { chooseOptional: vi.fn(async () => []) });
    await finish(runGitHubConnect({}, none.deps));
    expect(none.calls).toContainEqual(['POST', '/api/github/app/connect', { kind: 'user' }]);
    expect(none.out()).not.toContain('Ask for one with:');
  });

  it('cli-picker.ac4: a 400 from the server prints its error and exits 1', async () => {
    const h = harness([NONE], {
      call: async (method, path, body) => (method === 'POST' && path.endsWith('/connect')
        ? { status: 400, json: { error: 'This is not an optional permission or event.' } }
        : { status: 200, json: NONE }),
    });
    expect(await finish(runGitHubConnect({ with: 'nonsense' }, h.deps))).toBe(1);
    expect(h.err()).toBe('This is not an optional permission or event.');
  });

  it('review-fix: an already-connected App skips the picker and the POST entirely', async () => {
    const h = harness([CONNECTED]);
    expect(await finish(runGitHubConnect({}, h.deps))).toBe(0);
    expect(h.deps.chooseOptional).not.toHaveBeenCalled();
    expect(h.calls.some(([method, path]) => method === 'POST' && path.endsWith('/connect'))).toBe(false);
    expect(h.out()).toContain('GitHub is connected (overdeck-octo).');
  });

  it('creates the App in an organization', async () => {
    const h = harness([NONE, CONNECTED]);
    await finish(runGitHubConnect({ org: 'acme' }, h.deps));
    expect(h.calls).toContainEqual(['POST', '/api/github/app/connect', { kind: 'organization', login: 'acme' }]);
  });

  it.each([
    ['--no-open', { open: false }, {}],
    ['no browser', {}, { hasBrowser: () => false }],
  ])('prints the links and the ssh way with %s', async (_name, options, over) => {
    const h = harness([NONE, CREATED, CONNECTED], over);
    expect(await finish(runGitHubConnect(options, h.deps))).toBe(0);
    expect(h.deps.openBrowser).not.toHaveBeenCalled();
    expect(h.out()).toContain(START_URL);
    expect(h.out()).toContain(INSTALL_URL);
    expect(h.out()).toMatch(/ssh -L 3011:localhost:3011 \S+/);
  });

  it('goes on with an App that only waits for its installation', async () => {
    const h = harness([CREATED, CREATED, CONNECTED]);
    expect(await finish(runGitHubConnect({}, h.deps))).toBe(0);
    expect(h.calls.some(([method]) => method === 'POST')).toBe(false);
    expect(vi.mocked(h.deps.openBrowser).mock.calls).toEqual([[INSTALL_URL]]);
  });

  it('prints why the dashboard refuses and exits 1', async () => {
    const base = harness([NONE]);
    const h = harness([NONE], {
      call: async (method, path, body) => (method === 'POST'
        ? { status: 409, json: { error: 'This is a second dashboard. Connect GitHub from the main one.' } }
        : base.deps.call(method, path, body)),
    });
    expect(await finish(runGitHubConnect({}, h.deps))).toBe(1);
    expect(h.err()).toBe('This is a second dashboard. Connect GitHub from the main one.');
    expect(h.deps.openBrowser).not.toHaveBeenCalled();
  });

  it('says so when the dashboard does not run', async () => {
    const h = harness([new DashboardUnreachableError('refused')]);
    expect(await finish(runGitHubConnect({}, h.deps))).toBe(1);
    expect(h.err()).toContain('pan up');
  });

  it('prints a failed setup with the delete link, and a setup the dashboard lost', async () => {
    const failed = harness([NONE, { ...NONE, connect: { state: 'failed', startUrl: null, message: 'GitHub refused the setup code (404).', deleteUrl: 'https://github.com/settings/apps' } }]);
    expect(await finish(runGitHubConnect({}, failed.deps))).toBe(1);
    expect(failed.err()).toContain('GitHub refused the setup code (404).');
    expect(failed.err()).toContain('https://github.com/settings/apps');
    const lost = harness([NONE]);
    expect(await finish(runGitHubConnect({}, lost.deps))).toBe(1);
    expect(lost.err()).toContain('lost this setup');
  });

  it('gives up after 60 minutes', async () => {
    const h = harness([NONE, PENDING]);
    const code = runGitHubConnect({}, h.deps);
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(h.err()).toBe('');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await code).toBe(1);
    expect(h.err()).toContain('60 minutes');
  });
});

describe('pan github status', () => {
  const issues = { ...gitHubAppRequirements().find(({ name }) => name === 'issues')!, current: null };

  it('shows the missing rows without the dashboard, and exits 0', async () => {
    const call = vi.fn(async () => { throw new DashboardUnreachableError('refused'); });
    const h = harness([], {
      call,
      check: async () => ({ ...COMPLETE, missing: [issues], installations: [{ id: '2', account: 'acme', missing: [issues], reviewUrl: 'https://github.com/settings/installations/2' }] }),
    });
    expect(await runGitHubStatus({}, h.deps)).toBe(0);
    expect(call).not.toHaveBeenCalled();
    expect(h.out()).toContain('Connected: overdeck-octo');
    expect(h.out()).toContain(issues.reason);
    expect(h.out()).toContain(COMPLETE.permissionsUrl!);
    expect(h.out()).toContain('acme has not accepted:');
    expect(h.out()).toContain('https://github.com/settings/installations/2');
  });

  it.each([
    ['none', 'pan github connect'],
    ['incomplete', 'private-key.pem is missing'],
    ['created', INSTALL_URL],
    ['connected', 'All required permissions and events are there.'],
  ] as const)('explains state %s', async (state, text) => {
    const h = harness([], { readState: async () => state, readMissingFile: async () => 'private-key.pem' });
    expect(await runGitHubStatus({}, h.deps)).toBe(0);
    expect(h.out()).toContain(text);
  });

  it('prints JSON with the state and the check and nothing secret', async () => {
    const h = harness([], { check: async () => ({ ...COMPLETE, missing: [issues] }) });
    expect(await runGitHubStatus({ json: true }, h.deps)).toBe(0);
    const json = JSON.parse(h.out()) as Record<string, unknown>;
    expect(Object.keys(json)).toEqual(['state', 'slug', 'installUrl', 'check']);
    expect(json).toMatchObject({ state: 'connected', check: { missing: [{ name: 'issues' }] } });
    for (const text of [STATE_VALUE, 'startUrl', 'BEGIN', 'secret']) expect(h.out()).not.toContain(text);
  });

  const optionalChecksWrite = { ...gitHubAppRequirements().find(({ name, tier }) => name === 'checks' && tier === 'optional')!, current: null };
  const optionalPush = { ...gitHubAppRequirements().find(({ name, tier }) => name === 'push' && tier === 'optional')!, current: null };

  it('status-optional.ac1, ac2: no required row missing, but optional rows are listed and end with one link', async () => {
    const h = harness([], { check: async () => ({ ...COMPLETE, optionalMissing: [optionalChecksWrite, optionalPush] }) });
    expect(await runGitHubStatus({}, h.deps)).toBe(0);
    expect(h.out()).toContain('All required permissions and events are there.');
    expect(h.out()).toContain('Optional, not granted (Overdeck works without them):');
    expect(h.out()).toContain(optionalChecksWrite.reason);
    expect(h.out()).toContain(optionalPush.reason);
    expect(h.out()).toContain(`To add one: ${COMPLETE.permissionsUrl!}`);
  });

  it('status-optional.ac3: names an installation that has not accepted an optional row', async () => {
    const h = harness([], {
      check: async () => ({
        ...COMPLETE,
        installations: [{ id: '2', account: 'acme', missing: [], optionalMissing: [optionalChecksWrite], reviewUrl: 'https://github.com/settings/installations/2' }],
      }),
    });
    expect(await runGitHubStatus({}, h.deps)).toBe(0);
    expect(h.out()).toContain('Optional, not accepted by acme:');
    expect(h.out()).toContain(optionalChecksWrite.reason);
    expect(h.out()).toContain(`To add one: ${COMPLETE.permissionsUrl!}`);
  });

  it('status-optional.ac4: --json prints check.optionalMissing and exits 0', async () => {
    const h = harness([], { check: async () => ({ ...COMPLETE, optionalMissing: [optionalChecksWrite] }) });
    expect(await runGitHubStatus({ json: true }, h.deps)).toBe(0);
    const json = JSON.parse(h.out()) as Record<string, unknown>;
    expect(json).toMatchObject({ check: { optionalMissing: [{ name: 'checks', access: 'write' }] } });
  });
});
