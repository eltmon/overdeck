/** PAN-4651 WI-21 (D-4651-16): fleet palette hits group per machine and open the linked conversation. */
import { describe, expect, it, vi } from 'vitest';

import { fleetHitActions } from '../palette-fleet-hits';
import type { PaletteConversationHit } from '../palette-conversation-hits';

const HIT: PaletteConversationHit = {
  sessionId: 'sess-1', conversationId: '@env-desk/conv-a', projectId: '', projectKey: null, title: 'Fix the cache', archived: false,
  matchTier: 'title', hitCount: 0, role: '', ts: null, byteOffset: null, displayContent: 'Fix the cache', excerpt: '', excerptSegments: [], rank: 1,
};

describe('fleet palette hits (PAN-4651 WI-21)', () => {
  it('ac21: groups hits "On desk" with @<env>/<name> ids, and choosing one opens /conv/@<env>/<name>', () => {
    const open = vi.fn();
    const actions = fleetHitActions([
      { environmentId: 'env-desk', label: 'desk', conversations: [{ ...HIT, harness: 'ohmypi', lastMatchAt: '2026-05-01' }] },
      { environmentId: 'env-lab', label: 'lab', conversations: [], error: 'did not answer within 2.5 s' },
    ], open);
    expect(actions.map((action) => [action.group, action.label])).toEqual([['On desk', 'Fix the cache']]);
    expect(actions[0]!.description).toContain('Oh My Pi');
    expect(actions[0]!.sortTs).toBe('2026-05-01');
    actions[0]!.onSelect();
    expect(open).toHaveBeenCalledWith('/conv/@env-desk/conv-a');
  });
});

describe('fleet palette hits origin filter (PAN-5849)', () => {
  const machines = [{
    environmentId: 'env-desk',
    label: 'desk',
    conversations: [
      { ...HIT, conversationId: '@env-desk/agent-made', startedBy: 'agent' as const, startedFrom: 'Flywheel' },
      { ...HIT, conversationId: '@env-desk/mine', startedBy: 'operator' as const },
      { ...HIT, conversationId: '@env-desk/older-peer' },
    ],
  }];
  const ids = (actions: ReturnType<typeof fleetHitActions>) => actions.map((action) => action.id);

  it('mine drops agent hits and keeps operator and unlabelled hits', () => {
    expect(ids(fleetHitActions(machines, vi.fn(), 'mine'))).toEqual(['fleet-@env-desk/mine-title', 'fleet-@env-desk/older-peer-title']);
  });

  it('agents keeps only the agent hit', () => {
    expect(ids(fleetHitActions(machines, vi.fn(), 'agents'))).toEqual(['fleet-@env-desk/agent-made-title']);
  });

  it('describes an operator hit with You', () => {
    const operator = fleetHitActions(machines, vi.fn(), 'all').find((action) => action.id === 'fleet-@env-desk/mine-title');
    expect(operator?.description).toContain('You');
  });
});
