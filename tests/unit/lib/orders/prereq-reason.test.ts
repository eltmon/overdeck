/**
 * PAN-6398 WI-1: buildPrereqReasoner decides why an order-book item waits for
 * another, and prereqLabel renders that reason for the Orders page note.
 */
import { describe, expect, it } from 'vitest';

import type { SequenceEdge } from '../../../../src/lib/backlog/types.js';
import { buildPrereqReasoner, prereqLabel } from '../../../../src/lib/orders/prereq-reason.js';

const unblocks = (from: string, to: string, extra: Partial<SequenceEdge> = {}): SequenceEdge => ({
  from,
  to,
  type: 'unblocks',
  source: 'operator',
  confidence: 1,
  ...extra,
});
const contains = (from: string, to: string): SequenceEdge => ({
  from,
  to,
  type: 'contains',
  source: 'github-ref',
  confidence: 1,
});

const noZones = { zones: [], effectiveZones: () => [] };

describe('buildPrereqReasoner', () => {
  it('returns dependency for a direct enforced unblocks edge', () => {
    const reason = buildPrereqReasoner({ edges: [unblocks('PAN-1', 'PAN-2')], ...noZones });
    expect(reason('PAN-1', 'PAN-2')).toEqual({ kind: 'dependency' });
    expect(reason('PAN-2', 'PAN-1')).toBeNull();
  });

  it('returns dependency when the edge points into an epic that contains the issue two levels down', () => {
    const reason = buildPrereqReasoner({
      edges: [unblocks('PAN-1', 'PAN-10'), contains('PAN-10', 'PAN-11'), contains('PAN-11', 'PAN-2')],
      ...noZones,
    });
    expect(reason('PAN-1', 'PAN-2')).toEqual({ kind: 'dependency' });
    expect(reason('PAN-1', 'PAN-11')).toEqual({ kind: 'dependency' });
  });

  it('does not count a dismissed edge or a low-confidence ai-inferred edge as a dependency', () => {
    const dismissed = buildPrereqReasoner({ edges: [unblocks('PAN-1', 'PAN-2', { dismissed: true })], ...noZones });
    expect(dismissed('PAN-1', 'PAN-2')).toBeNull();

    const inferred = buildPrereqReasoner({
      edges: [unblocks('PAN-1', 'PAN-2', { source: 'ai-inferred', confidence: 0.5 })],
      ...noZones,
    });
    expect(inferred('PAN-1', 'PAN-2')).toBeNull();
  });

  it('returns the shared zone with its catalog title', () => {
    const reason = buildPrereqReasoner({
      edges: [],
      zones: [{ id: 'connect-worker', title: 'Connect Worker' }],
      effectiveZones: (id) => (id === 'PAN-1' || id === 'PAN-2' ? ['connect-worker'] : []),
    });
    expect(reason('PAN-1', 'PAN-2')).toEqual({ kind: 'zone', zone: 'connect-worker', zoneTitle: 'Connect Worker' });
  });

  it('picks the first shared zone in catalog order', () => {
    const reason = buildPrereqReasoner({
      edges: [],
      zones: [
        { id: 'z1', title: 'Zone One' },
        { id: 'z2', title: 'Zone Two' },
      ],
      effectiveZones: (id) => (id === 'PAN-1' || id === 'PAN-2' ? ['z2', 'z1'] : []),
    });
    expect(reason('PAN-1', 'PAN-2')).toEqual({ kind: 'zone', zone: 'z1', zoneTitle: 'Zone One' });
  });

  it('prefers dependency over a shared zone', () => {
    const reason = buildPrereqReasoner({
      edges: [unblocks('PAN-1', 'PAN-2')],
      zones: [{ id: 'z1', title: 'Zone One' }],
      effectiveZones: () => ['z1'],
    });
    expect(reason('PAN-1', 'PAN-2')).toEqual({ kind: 'dependency' });
  });

  it('returns null when nothing links the two issues', () => {
    const reason = buildPrereqReasoner({
      edges: [unblocks('PAN-3', 'PAN-4')],
      zones: [{ id: 'z1', title: 'Zone One' }],
      effectiveZones: (id) => (id === 'PAN-1' ? ['z1'] : []),
    });
    expect(reason('PAN-1', 'PAN-2')).toBeNull();
  });

  it('matches ids case-insensitively and asks effectiveZones with upper-case ids', () => {
    const asked: string[] = [];
    const reason = buildPrereqReasoner({
      edges: [unblocks('pan-1', 'Pan-2')],
      zones: [{ id: 'z1', title: 'Zone One' }],
      effectiveZones: (id) => {
        asked.push(id);
        return id === 'PAN-5' || id === 'PAN-6' ? ['z1'] : [];
      },
    });
    expect(reason('PAN-1', 'pan-2')).toEqual({ kind: 'dependency' });
    expect(reason('pan-5', 'pan-6')).toEqual({ kind: 'zone', zone: 'z1', zoneTitle: 'Zone One' });
    expect(asked).toEqual(['PAN-5', 'PAN-6']);
  });
});

describe('prereqLabel', () => {
  it('renders the three reason shapes exactly', () => {
    expect(prereqLabel('PAN-1', { kind: 'dependency' })).toBe('PAN-1 (dependency)');
    expect(prereqLabel('PAN-1', { kind: 'zone', zone: 'connect-worker', zoneTitle: 'Connect Worker' })).toBe(
      'PAN-1 (same area: Connect Worker)',
    );
    expect(prereqLabel('PAN-1', null)).toBe('PAN-1');
  });
});
