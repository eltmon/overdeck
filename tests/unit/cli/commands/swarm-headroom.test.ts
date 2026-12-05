/** PAN-6057 WI-22: `pan swarm` prints pre-flight headroom lines and always starts the foreman. */
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import type { SwarmCommandDeps } from '../../../../src/cli/commands/swarm.js';
import { swarmCommand } from '../../../../src/cli/commands/swarm.js';
import type { XBriefDocument } from '../../../../src/lib/xbrief/types.js';

const doc = {
  status: 'active',
  xBRIEFInfo: { version: '0.6' },
  plan: { id: 'PAN-1', title: 't', status: 'active', edges: [], items: [{ id: 'wi-1', title: 'wi-1', status: 'pending', metadata: { readiness: 'ready', files_scope: ['a.ts'] } }] },
} as unknown as XBriefDocument;

function deps(headroomWarnings: SwarmCommandDeps['headroomWarnings']) {
  const order: string[] = [];
  const out: string[] = [];
  const d = {
    resolveProjectFromIssueSync: () => ({ projectName: 'overdeck', projectPath: '/repo' }),
    findSpecByIssue: () => Effect.succeed({ path: '/repo/x.json', filename: 'x.json', issueId: 'PAN-1', document: doc, status: 'active' }),
    analyzeSwarmReadiness: () => ({
      items: ['wi-1', 'wi-2'].map((id) => ({ id, readiness: 'ready', slotEligible: true, scopeConfidence: 'high', missingScope: false, overlaps: [] })),
      waves: [], conflictGroups: [], overlapMatrix: {}, swarmEligible: true,
    }),
    ensureWorkspace: async () => '/repo/workspaces/feature-pan-1',
    resolveSwarmPolicy: () => ({ mode: 'auto', maxSlots: 3, autoAdvance: true, source: { mode: 'global', maxSlots: 'default', autoAdvance: 'default' } }),
    writeSwarmPolicyMode: async () => undefined,
    readSwarmHold: () => undefined,
    ensureSwarmForeman: vi.fn(async () => { order.push('foreman'); return ['[swarm] spawned foreman']; }),
    headroomWarnings,
    console: {
      log: (line: string) => void out.push(line),
      error: (line: string) => { order.push('warn'); out.push(line); },
    },
  } as unknown as SwarmCommandDeps;
  return { d, order, out };
}

describe('pan swarm headroom pre-flight (PAN-6057)', () => {
  it('prints the headroom line, then starts the foreman (preflight-swarm.ac1)', async () => {
    const line = 'Headroom: Claude weekly limit at 84% (resets Sat 4:00 PM). The run starts anyway.';
    const { d, order, out } = deps(async () => [line]);
    const result = await swarmCommand('PAN-1', d);
    expect(result.ok).toBe(true);
    expect(order).toEqual(['warn', 'foreman']);
    expect(out.some((text) => text.includes(line))).toBe(true);
  });

  it('starts the foreman and prints no headroom line when the check fails (preflight-swarm.ac2)', async () => {
    const { d, order, out } = deps(async () => { throw new Error('dashboard down'); });
    const result = await swarmCommand('PAN-1', d);
    expect(result.ok).toBe(true);
    expect(order).toEqual(['foreman']);
    expect(out.some((text) => text.includes('Headroom'))).toBe(false);
  });
});
