/**
 * Global test setup for Overdeck tests
 */

import { vi, beforeEach, afterEach } from 'vitest';
import { rmSync, mkdirSync, existsSync } from 'fs';
import { join } from 'path';

// Test fixtures directory
export const FIXTURES_DIR = join(__dirname, 'fixtures');
const TEMP_ROOT_DIR = join(__dirname, '.temp');
const TEMP_WORKER_ID = process.env.VITEST_POOL_ID ?? String(process.pid);
export const TEMP_DIR = join(TEMP_ROOT_DIR, `worker-${TEMP_WORKER_ID}`);

// Collapse merge-agent polling intervals in tests so syncMainIntoWorkspace
// conflict tests finish in milliseconds instead of 5s each. See merge-agent.ts.
process.env.OVERDECK_TEST_POLL_MS = '10';

// Don't pin PAN_YOLO globally — tests should exercise the production default
// (auto mode). Test files that assert on the legacy bypass strings opt in
// locally with `process.env.PAN_YOLO = 'true'` in their beforeEach.
delete process.env.PAN_YOLO;

// PAN-3956: Herdr is the strict default terminal backend — no binary/socket
// means launches throw instead of falling back to tmux. Test workers use a tmp
// OVERDECK_HOME whose Herdr session socket never exists, so they run on the
// explicit tmux policy (as every isolated stack does). Tests that exercise the
// Herdr policy set the env var themselves or mock `hostTerminalBackendName`.
process.env.OVERDECK_TERMINAL_BACKEND ??= 'tmux';

// PAN-5168 D8: host-tools.ts treats a missing tool as found under this flag,
// so tests that mock `child_process` for docker/tmux keep behaving as before
// on a runner that has neither binary. Tests that need a missing tool call
// `setHostToolFinderForTests(() => null)` instead.
process.env.OVERDECK_TEST_ASSUME_HOST_TOOLS = '1';

// PAN-5754 / PAN-6073: an isolated Claude Code launch finds its sandbox binaries (and may download
// socat). Tests that launch an agent see both present and nothing prepended to PATH; tests of the
// lookup itself clear this with `setSandboxFinderForTests(null)`. A global, so no child inherits it.
(globalThis as Record<symbol, unknown>)[Symbol.for('overdeck.agentIsolation.sandboxFinderForTests')] =
  async () => ({ managedSocatDir: null, linked: {}, missing: [], notes: [] });

// PAN-5697: the dashboard's managed-Traefik identity reads the Docker daemon.
// Test workers never do; suites that need an identity pin one with
// `_setManagedTraefikIdentityForTests`.
process.env.OVERDECK_TEST_NO_DOCKER_IDENTITY = '1';

// Clean up temp directory before each test
beforeEach(() => {
  try {
    if (existsSync(TEMP_DIR)) {
      rmSync(TEMP_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  } catch (error) {
    // Ignore cleanup errors
  }
  try {
    mkdirSync(TEMP_DIR, { recursive: true });
  } catch (error) {
    // Directory might already exist from another test running in parallel
  }
});

// Clean up temp directory after each test suite
afterEach(() => {
  if (existsSync(TEMP_DIR)) {
    try {
      rmSync(TEMP_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (error) {
      // Ignore cleanup errors
      console.warn('Failed to clean up TEMP_DIR in afterEach:', error);
    }
  }
});

// Mock console to reduce noise in tests (optional)
// Uncomment if needed:
// vi.spyOn(console, 'log').mockImplementation(() => {});
// vi.spyOn(console, 'error').mockImplementation(() => {});

// Global mock for execa to avoid actual shell commands
vi.mock('execa', async (importOriginal) => {
  const actual = await importOriginal() as any;
  return {
    ...actual,
    execa: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    execaSync: vi.fn().mockReturnValue({ stdout: '', stderr: '', exitCode: 0 }),
  };
});
