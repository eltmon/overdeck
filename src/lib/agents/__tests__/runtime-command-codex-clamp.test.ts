/**
 * PAN-5754 D-13 (WI-23): getCodexLauncherFields never gives an isolated role
 * danger-full-access, and keeps full access for the Flywheel (not isolated).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workerDir, workerFactsPath } from '../worker/ids.js';

vi.mock('../../config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadConfigSync: vi.fn(() => ({ config: { apiKeys: {}, codex: { permissionMode: 'full-access' }, roles: {}, tieredExecution: { tiers: {} } } })),
}));

const initCodexHomeMock = vi.hoisted(() => vi.fn());
vi.mock('../../runtimes/codex.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  initCodexHome: initCodexHomeMock,
}));

import { getCodexLauncherFields } from '../runtime-command.js';

describe('getCodexLauncherFields isolation clamp (PAN-5754 D-13)', () => {
  beforeEach(() => initCodexHomeMock.mockClear());

  it('writes workspace-write for an isolated work agent configured for full access', async () => {
    await getCodexLauncherFields('agent-pan-1', 'gpt-5.6', '/tmp/ws', 'work');
    expect(initCodexHomeMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ sandboxMode: 'workspace-write', approvalPolicy: 'on-request' }));
  });

  it('keeps danger-full-access for the Flywheel', async () => {
    await getCodexLauncherFields('flywheel', 'gpt-5.6', '/tmp/ws', 'flywheel');
    expect(initCodexHomeMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ sandboxMode: 'danger-full-access', approvalPolicy: 'never', sandboxWorkspaceWrite: undefined }));
  });

  // PAN-5567: the clamped work agent still commits and pushes its branch without an approval request.
  it('gives the clamped work agent network access for its feature-branch push', async () => {
    await getCodexLauncherFields('agent-pan-1', 'gpt-5.6', '/tmp/ws', 'work');
    expect(initCodexHomeMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ sandboxWorkspaceWrite: expect.objectContaining({ networkAccess: true }) }));
  });

  it('gives a review agent no push sandbox', async () => {
    await getCodexLauncherFields('agent-pan-1-review', 'gpt-5.6', '/tmp/ws', 'review');
    expect(initCodexHomeMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ sandboxWorkspaceWrite: undefined }));
  });
});

describe('Codex worker commit permissions (PAN-6595)', () => {
  const id = 'agent-pan-1-worker-1';
  let base: string;
  let gitDir: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'worker-commit-'));
    vi.stubEnv('OVERDECK_HOME', base);
    mkdirSync(workerDir(id), { recursive: true });
    gitDir = join(base, 'repo', '.git', 'worktrees', 'worker');
    mkdirSync(gitDir, { recursive: true });
    mkdirSync(join(base, 'worker'));
    writeFileSync(join(base, 'worker', '.git'), `gitdir: ${gitDir}\n`);
    writeFileSync(join(gitDir, 'commondir'), '../..\n');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  async function launch(mode?: 'default' | 'read-only') {
    await getCodexLauncherFields(id, 'gpt-5.6', join(base, 'worker'), 'worker', undefined, {}, mode);
    return initCodexHomeMock.mock.lastCall![1].sandboxWorkspaceWrite;
  }

  it('uses the launch mode before worker.json exists', async () => {
    expect(await launch('read-only')).toBeUndefined();
    expect(await launch('default')).toMatchObject({ networkAccess: false, writableRoots: expect.arrayContaining([gitDir]) });
  });

  it('requires explicit writable facts on resume', async () => {
    expect(await launch()).toBeUndefined();
    for (const facts of ['{', '{}', '{"readOnly":true}']) {
      writeFileSync(workerFactsPath(id), facts);
      expect(await launch()).toBeUndefined();
    }
    writeFileSync(workerFactsPath(id), '{"readOnly":false}');
    expect(await launch()).toMatchObject({ networkAccess: false, writableRoots: expect.arrayContaining([gitDir]) });
    expect(await launch('read-only')).toBeUndefined();
  });
});
