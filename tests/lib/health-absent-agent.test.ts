import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-6414: proves pingAgent never creates agents/<id>/ on the real
// filesystem for an agent id with no state/runtime record — the phantom
// health.json this used to leave behind for not-yet-started work agents.

const { isAliveMock } = vi.hoisted(() => ({
  isAliveMock: vi.fn(),
}));

vi.mock('../../src/lib/agents/liveness.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/agents/liveness.js')>();
  return {
    ...actual,
    isAlive: isAliveMock,
  };
});

const AGENT_ID = 'agent-pan-6414-absent-test';

describe('PAN-6414: pingAgent never persists for a record-less agent id', () => {
  let home: string;
  let prevOverdeckHome: string | undefined;

  beforeEach(() => {
    isAliveMock.mockReset();
    isAliveMock.mockResolvedValue({ alive: false, reason: 'no-session' });

    home = mkdtempSync(join(tmpdir(), 'pan-6414-'));
    prevOverdeckHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = home;
    vi.resetModules();
  });

  afterEach(() => {
    if (prevOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = prevOverdeckHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('PAN-6414: agents/<id> does not exist after pingAgent', async () => {
    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent(AGENT_ID));

    expect(health.status).toBe('absent');
    expect(existsSync(join(home, 'agents', AGENT_ID))).toBe(false);
  });
});
