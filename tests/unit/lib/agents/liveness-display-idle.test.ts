/**
 * PAN-5843: `displayIdleAgeMs` ignores a runtime-mirror entry a fresh boot
 * seeded from the pane's `stateSince` (`updatedAtSequence` 0) — that guess
 * is not a work-activity signal — while `idleAgeMs` stays unchanged. Uses
 * the real mirror (`setAgentRuntimeMirror`) and heartbeat registration
 * (`registerLivenessHeartbeatLookup`); nothing here is mocked.
 */
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { setAgentRuntimeMirror } from '../../../../src/lib/agent-runtime-mirror.js';
import { displayIdleAgeMs, idleAgeMs, registerLivenessHeartbeatLookup } from '../../../../src/lib/agents/liveness.js';

const AGENT_ID = 'agent-pan-5843';
const NOW_MS = Date.parse('2026-07-07T12:00:00.000Z');

function seedMirror(updatedAtSequence: number): void {
  Effect.runSync(setAgentRuntimeMirror({
    [AGENT_ID]: {
      id: AGENT_ID,
      activity: 'idle',
      lastActivity: new Date(NOW_MS - 60_000).toISOString(),
      updatedAtSequence,
    },
  }));
}

afterEach(() => {
  Effect.runSync(setAgentRuntimeMirror({}));
  registerLivenessHeartbeatLookup(null);
});

describe('displayIdleAgeMs', () => {
  it('ignores a seeded mirror entry (updatedAtSequence 0) and falls back to the transcript heartbeat', () => {
    seedMirror(0);
    registerLivenessHeartbeatLookup(() => ({ timestamp: new Date(NOW_MS - 120 * 60_000) }));

    expect(displayIdleAgeMs(AGENT_ID, NOW_MS)).toBe(7_200_000);
  });

  it('counts an event-derived mirror entry (updatedAtSequence > 0) against the heartbeat', () => {
    seedMirror(42);
    registerLivenessHeartbeatLookup(() => ({ timestamp: new Date(NOW_MS - 120 * 60_000) }));

    expect(displayIdleAgeMs(AGENT_ID, NOW_MS)).toBe(60_000);
  });

  it('returns null for a seeded mirror entry with no heartbeat lookup registered', () => {
    seedMirror(0);

    expect(displayIdleAgeMs(AGENT_ID, NOW_MS)).toBeNull();
  });

  it('leaves idleAgeMs unchanged: a seeded entry still counts toward its own idle age', () => {
    seedMirror(0);
    registerLivenessHeartbeatLookup(() => ({ timestamp: new Date(NOW_MS - 120 * 60_000) }));

    expect(idleAgeMs(AGENT_ID, NOW_MS)).toBe(60_000);
  });
});
