/**
 * PAN-7807: the CLI doors for a ticket of a prefix that two projects share and that has no chosen
 * home. Each exits 1 with the text that names the projects and `pan project home`, and creates or
 * deletes nothing. The registry, the folders and the records are real.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { seedSharedPrefix } from '../../helpers/shared-prefix.js';

const mocks = vi.hoisted(() => ({
  dashboardFetch: vi.fn(),
  closeOut: vi.fn(),
  resetToTodo: vi.fn(),
  createRemoteWorkspace: vi.fn(),
  createWorkspace: vi.fn(),
}));
vi.mock('../../../src/lib/lifecycle/index.js', () => ({ closeOut: mocks.closeOut, resetToTodo: mocks.resetToTodo }));
vi.mock('../../../src/lib/remote-workspace.js', () => ({ createRemoteWorkspace: mocks.createRemoteWorkspace }));
vi.mock('../../../src/lib/workspace-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/workspace-manager.js')>()),
  createWorkspace: mocks.createWorkspace,
}));
vi.mock('../../../src/lib/dashboard-client/agent-credential.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/dashboard-client/agent-credential.js')>()),
  dashboardFetch: mocks.dashboardFetch,
}));

import { closeOutCommand } from '../../../src/cli/commands/close.js';
import { planCommand } from '../../../src/cli/commands/plan.js';
import { findProjectRoot, issueCommand } from '../../../src/cli/commands/start.js';
import { wipeCommand } from '../../../src/cli/commands/wipe.js';
import { createCommand } from '../../../src/cli/commands/workspace-create.js';
import { issueHomeStatus } from '../../../src/lib/issue-home.js';

const HOME_TEXT = /ACME-2[\s\S]*analytics[\s\S]*monolith[\s\S]*pan project home ACME-2/;

let root: string;
let cleanup: () => void;
let printed: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7807-doors-')));
  for (const key of ['analytics', 'monolith', 'plain']) mkdirSync(join(root, key, '.git'), { recursive: true });
  const project = (key: string) => ({ path: join(root, key), issue_prefix: 'ACME', tracker: 'jira' as const });
  cleanup = seedSharedPrefix({ analytics: project('analytics'), monolith: project('monolith') });
  printed = '';
  const capture = (...args: unknown[]) => { printed += `${args.map(String).join(' ')}\n`; };
  vi.spyOn(console, 'error').mockImplementation(capture);
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { capture(chunk); return true; });
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  vi.stubEnv('OVERDECK_AGENT_ID', '');
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  cleanup();
  rmSync(root, { recursive: true, force: true });
});

/** Runs the command and answers its exit code. */
async function exitOf(run: () => Promise<unknown>): Promise<string> {
  try { await run(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  return 'no exit';
}

function expectNothingWritten(): void {
  for (const key of ['analytics', 'monolith', 'plain']) expect(readdirSync(join(root, key))).toEqual(['.git']);
  for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled();
}

describe('CLI doors for a ticket without a chosen home (PAN-7807)', () => {
  it.each([
    ['pan start', () => issueCommand('ACME-2', {} as never)],
    ['pan workspace create', () => createCommand('ACME-2', { local: true })],
    ['pan workspace create --remote', () => createCommand('ACME-2', { remote: true })],
    ['pan close', () => closeOutCommand('ACME-2', { force: true } as never)],
    ['pan wipe', () => wipeCommand('ACME-2', { yes: true })],
  ])('%s exits 1, names the projects, and changes nothing', async (_name, run) => {
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'plain'));

    expect(await exitOf(run)).toBe('exit 1');
    expect(printed).toMatch(HOME_TEXT);
    expectNothingWritten();
  });

  // homeless-ticket-routes.test.ts proves that the route answers this 409.
  it('pan plan exits 1 with the text of the route', async () => {
    const status = issueHomeStatus('ACME-2');
    mocks.dashboardFetch.mockResolvedValue(new Response(JSON.stringify({ error: status.kind === 'missing' ? status.message : '' }), { status: 409 }));

    expect(await exitOf(() => planCommand('acme-2', {}))).toBe('exit 1');
    expect(printed).toMatch(HOME_TEXT);
  });

  it('pan start in a repository of no registered project still finds that repository', () => {
    const nested = join(root, 'plain', 'src', 'deep');
    mkdirSync(nested, { recursive: true });
    vi.spyOn(process, 'cwd').mockReturnValue(nested);

    expect(findProjectRoot('ZED-1')).toBe(join(root, 'plain'));
    expect(existsSync(join(root, 'plain', 'workspaces'))).toBe(false);
  });
});
