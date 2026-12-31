/** PAN-8091: the CLI doors that would build a ticket in a folder without Git. Real registry and folders. */
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { seedSharedPrefix } from '../../helpers/shared-prefix.js';

const mocks = vi.hoisted(() => ({ dashboardFetch: vi.fn(), createRemoteWorkspace: vi.fn(), createWorkspace: vi.fn() }));
vi.mock('../../../src/lib/remote-workspace.js', () => ({ createRemoteWorkspace: mocks.createRemoteWorkspace }));
vi.mock('../../../src/lib/workspace-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/workspace-manager.js')>()),
  createWorkspace: mocks.createWorkspace,
}));
vi.mock('../../../src/lib/dashboard-client/agent-credential.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/dashboard-client/agent-credential.js')>()),
  dashboardFetch: mocks.dashboardFetch,
}));

import { issueCommand } from '../../../src/cli/commands/start.js';
import { createCommand } from '../../../src/cli/commands/workspace-create.js';

const REFUSAL = 'Notes is a folder without Git. Planning and conversations work here. Building needs a Git repository.';

let root: string;
let cleanup: () => void;
let printed: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plain-folder-doors-')));
  mkdirSync(join(root, 'notes'));
  cleanup = seedSharedPrefix({ notes: { name: 'Notes', path: join(root, 'notes'), issue_prefix: 'NOTE' } });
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

describe('CLI doors for a ticket of a folder without Git', () => {
  it.each([
    ['pan start', () => issueCommand('NOTE-2', {} as never)],
    ['pan start --plan auto', () => issueCommand('NOTE-2', { plan: 'auto' } as never)],
    ['pan start --plan inline', () => issueCommand('NOTE-2', { plan: 'inline' } as never)],
    ['pan start --remote', () => issueCommand('NOTE-2', { remote: true } as never)],
    ['pan workspace create', () => createCommand('NOTE-2', { local: true })],
    ['pan workspace create --remote', () => createCommand('NOTE-2', { remote: true })],
  ])('%s exits 1 with the refusal and makes no directory', async (_name, run) => {
    const outcome = await run().then(() => 'no exit', (error: Error) => error.message);
    expect(outcome).toBe('exit 1');
    expect(printed).toContain(REFUSAL);
    expect(readdirSync(join(root, 'notes'))).toEqual([]);
    for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled();
  });
});
