/**
 * PAN-5754 D-13 (WI-23): getCodexLauncherFields never gives an isolated role
 * danger-full-access, and keeps full access for the Flywheel (not isolated).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadConfigSync: vi.fn(() => ({ config: { codex: { permissionMode: 'full-access' }, roles: {}, tieredExecution: { tiers: {} } } })),
}));

const initCodexHomeMock = vi.hoisted(() => vi.fn());
vi.mock('../../runtimes/codex.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  initCodexHome: initCodexHomeMock,
}));

import { getCodexLauncherFields } from '../runtime-command.js';

describe('getCodexLauncherFields isolation clamp (PAN-5754 D-13)', () => {
  beforeEach(() => initCodexHomeMock.mockClear());

  it('writes workspace-write for an isolated work agent configured for full access', () => {
    getCodexLauncherFields('agent-pan-1', 'gpt-5.6', '/tmp/ws', 'work');
    expect(initCodexHomeMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ sandboxMode: 'workspace-write', approvalPolicy: 'on-request' }));
  });

  it('keeps danger-full-access for the Flywheel', () => {
    getCodexLauncherFields('flywheel', 'gpt-5.6', '/tmp/ws', 'flywheel');
    expect(initCodexHomeMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ sandboxMode: 'danger-full-access', approvalPolicy: 'never', sandboxWorkspaceWrite: undefined }));
  });

  // PAN-5567: the clamped work agent still commits and pushes its branch without an approval request.
  it('gives the clamped work agent network access for its feature-branch push', () => {
    getCodexLauncherFields('agent-pan-1', 'gpt-5.6', '/tmp/ws', 'work');
    expect(initCodexHomeMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ sandboxWorkspaceWrite: expect.objectContaining({ networkAccess: true }) }));
  });

  it('gives a review agent no push sandbox', () => {
    getCodexLauncherFields('agent-pan-1-review', 'gpt-5.6', '/tmp/ws', 'review');
    expect(initCodexHomeMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ sandboxWorkspaceWrite: undefined }));
  });
});
