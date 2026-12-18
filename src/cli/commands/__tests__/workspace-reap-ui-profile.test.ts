import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * PAN-6449 review fix: `pan workspace reap --apply` must pass `--profile ui`
 * on `compose down`, or a ui-profile frontend/server (and its volume and
 * network) survive reap while only `dev` is removed — leaving the candidate
 * listed again on the next run.
 */

const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFile: execFileMock };
});

vi.mock('../../../lib/workspace/orphan-networks.js', () => ({
  findOrphanedWorkspaceNetworks: vi.fn(async () => []),
  removeOrphanedWorkspaceNetwork: vi.fn(),
}));

vi.mock('../../../lib/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/paths.js')>()),
  getOverdeckHome: () => '/nonexistent-overdeck-home-pan-6449-reap',
}));

let tmpDir: string;
let composeFile: string;

describe('workspace reap: composeDown includes the ui profile (PAN-6449)', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'pan-6449-reap-'));
    composeFile = join(tmpDir, 'docker-compose.devcontainer.yml');
    writeFileSync(composeFile, 'services: {}\n');

    execFileMock.mockReset();
    execFileMock.mockImplementation((
      cmd: string,
      args: string[],
      _opts: unknown,
      cb: (e: null, r: { stdout: string; stderr: string }) => void,
    ) => {
      if (cmd === 'docker' && args[0] === 'ps' && args.includes('name=feature-')) {
        cb(null, { stdout: 'abc123\n', stderr: '' });
        return;
      }
      if (cmd === 'docker' && args[0] === 'inspect') {
        const container = {
          Id: 'abc123',
          Name: '/overdeck-feature-pan-9999-init-1',
          Created: '2026-01-01T00:00:00.000000000Z',
          Config: {
            Labels: {
              'com.docker.compose.project': 'overdeck-feature-pan-9999',
              'com.docker.compose.project.config_files': composeFile,
              'com.docker.compose.project.working_dir': tmpDir,
            },
          },
          State: { Status: 'exited', ExitCode: 3 },
        };
        cb(null, { stdout: `${JSON.stringify(container)}\n`, stderr: '' });
        return;
      }
      // Every other docker call (compose down, network ls, ...): succeed with no output.
      cb(null, { stdout: '', stderr: '' });
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('passes --profile ui before down when compose files exist', async () => {
    const { workspaceReapCommand } = await import('../workspace-reap.js');
    await workspaceReapCommand({ days: '7', apply: true, yes: true });

    const downCall = execFileMock.mock.calls.find(
      ([cmd, args]) => cmd === 'docker' && Array.isArray(args) && args[0] === 'compose' && args.includes('down'),
    );
    expect(downCall).toBeDefined();
    const args = downCall![1] as string[];
    expect(args).toEqual([
      'compose', '-f', composeFile, '-p', 'overdeck-feature-pan-9999', '--profile', 'ui', 'down', '-v', '--remove-orphans',
    ]);
  });

  it('keeps the -p-only fallback (no --profile) when no compose files were found', async () => {
    execFileMock.mockImplementation((
      cmd: string,
      args: string[],
      _opts: unknown,
      cb: (e: null, r: { stdout: string; stderr: string }) => void,
    ) => {
      if (cmd === 'docker' && args[0] === 'ps' && args.includes('name=feature-')) {
        cb(null, { stdout: 'abc123\n', stderr: '' });
        return;
      }
      if (cmd === 'docker' && args[0] === 'inspect') {
        const container = {
          Id: 'abc123',
          Name: '/overdeck-feature-pan-9998-init-1',
          Created: '2026-01-01T00:00:00.000000000Z',
          Config: { Labels: { 'com.docker.compose.project': 'overdeck-feature-pan-9998' } },
          State: { Status: 'exited', ExitCode: 3 },
        };
        cb(null, { stdout: `${JSON.stringify(container)}\n`, stderr: '' });
        return;
      }
      cb(null, { stdout: '', stderr: '' });
    });

    const { workspaceReapCommand } = await import('../workspace-reap.js');
    await workspaceReapCommand({ days: '7', apply: true, yes: true });

    const downCall = execFileMock.mock.calls.find(
      ([cmd, args]) => cmd === 'docker' && Array.isArray(args) && args[0] === 'compose' && args.includes('down'),
    );
    expect(downCall).toBeDefined();
    const args = downCall![1] as string[];
    expect(args).toEqual(['compose', '-p', 'overdeck-feature-pan-9998', 'down', '-v', '--remove-orphans']);
  });
});
