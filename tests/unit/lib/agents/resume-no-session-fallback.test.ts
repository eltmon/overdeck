/**
 * PAN-6068: when resumeAgent finds no resumable session id, its refusal names
 * the command that launches the agent fresh (`pan start` for a work agent,
 * `pan plan` for a planning agent). Drives the real resumeAgent with a temp
 * OVERDECK_HOME state file and only the session lookup mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../../../src/lib/persistent-logger.js', () => ({
  logDeaconEvent: vi.fn(),
  logAgentLifecycle: vi.fn(),
}));

vi.mock('../../../../src/lib/review-lifecycle-guard.js', () => ({
  withReviewLifecycleGuardForAgent: (_id: string, fn: () => unknown) => fn(),
}));

vi.mock('../../../../src/lib/agents/activity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/agents/activity.js')>()),
  resolveLatestSessionId: vi.fn(() => ({ sessionId: undefined, checked: ['sessions.json', 'runtime.json'] })),
  saveSessionId: vi.fn(),
}));

import { resumeAgent } from '../../../../src/lib/agents/resume.js';

let tempHome: string;
let prevOverdeckHome: string | undefined;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'pan-6068-resume-'));
  prevOverdeckHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = tempHome;
});

afterEach(() => {
  if (prevOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = prevOverdeckHome;
  rmSync(tempHome, { recursive: true, force: true });
});

function writeState(agentId: string, issueId: string, role: string): void {
  mkdirSync(join(tempHome, 'agents', agentId), { recursive: true });
  writeFileSync(
    join(tempHome, 'agents', agentId, 'state.json'),
    JSON.stringify({
      id: agentId,
      issueId,
      workspace: tempHome,
      harness: 'claude-code',
      role,
      model: 'claude-opus-5-5',
      // A settled failed launch: stopped, with no session to resume.
      status: 'stopped',
      startedAt: '2026-12-04T00:30:48.000Z',
    }),
  );
}

describe('resumeAgent with no resumable session (PAN-6068)', () => {
  it('names pan start for a work agent', async () => {
    writeState('agent-pan-5986', 'PAN-5986', 'work');

    const result = await resumeAgent('agent-pan-5986');

    expect(result.success).toBe(false);
    expect(result.error).toContain('no resumable session id found');
    expect(result.error).toContain("Run 'pan start PAN-5986' to launch it fresh.");
  });

  it('names pan plan for a planning agent', async () => {
    writeState('planning-pan-6067', 'PAN-6067', 'plan');

    const result = await resumeAgent('planning-pan-6067');

    expect(result.error).toContain("Run 'pan plan PAN-6067' to launch it fresh.");
  });

  it('keeps the generic advice for a specialist role', async () => {
    writeState('agent-pan-6068-review', 'PAN-6068', 'review');

    const result = await resumeAgent('agent-pan-6068-review');

    expect(result.error).toContain('Start a fresh agent instead.');
  });
});
