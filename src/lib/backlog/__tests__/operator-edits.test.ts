import { describe, it, expect } from 'vitest';
import { applyDependencyEdit, applyZoneMembershipEdit, applyZoneCatalogEdit } from '../operator-edits.js';
import type { SequenceDoc, SequenceNode } from '../types.js';

function node(overrides: Partial<SequenceNode> & { issue: string }): SequenceNode {
  return {
    rank: 1,
    size: 'M',
    importance: 'high',
    score: 50,
    condition: 'ok',
    dependsOn: [],
    zones: [],
    why: 'Why.',
    gate: 'auto',
    planning: 'auto',
    ...overrides,
  };
}

function baseDoc(overrides: Partial<SequenceDoc>): SequenceDoc {
  return {
    version: 2,
    project: 'overdeck',
    generatedAt: '2026-12-20T00:00:00Z',
    model: 'claude-opus-5-5',
    pass: 'creation',
    openCount: 1,
    zones: [],
    nodes: [],
    edges: [],
    ...overrides,
  };
}

describe('applyDependencyEdit – add', () => {
  it('adds an operator edge for the pair', () => {
    const doc = baseDoc({ nodes: [node({ issue: 'PAN-1' }), node({ issue: 'PAN-2' })] });
    const result = applyDependencyEdit(doc, { from: 'pan-1', to: 'pan-2', action: 'add' });
    expect(result).toEqual({ ok: true });
    expect(doc.edges).toEqual([{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }]);
  });

  it('upper-cases and trims the ids', () => {
    const doc = baseDoc({ nodes: [node({ issue: 'PAN-1' }), node({ issue: 'PAN-2' })] });
    applyDependencyEdit(doc, { from: '  pan-1  ', to: ' pan-2 ', action: 'add' });
    expect(doc.edges[0]).toMatchObject({ from: 'PAN-1', to: 'PAN-2' });
  });

  it('replaces an existing operator edge for the pair rather than duplicating it', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1' }), node({ issue: 'PAN-2' })],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true }],
    });
    const result = applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-2', action: 'add' });
    expect(result).toEqual({ ok: true });
    expect(doc.edges).toEqual([{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }]);
  });

  it('leaves a non-operator edge for the pair in place (the write door drops it on the next write)', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1' }), node({ issue: 'PAN-2' })],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'ai-inferred', confidence: 0.9 }],
    });
    applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-2', action: 'add' });
    expect(doc.edges).toHaveLength(2);
    expect(doc.edges).toContainEqual({ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 });
    expect(doc.edges).toContainEqual({ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'ai-inferred', confidence: 0.9 });
  });

  it('rejects from === to as invalid', () => {
    const doc = baseDoc({ nodes: [node({ issue: 'PAN-1' })] });
    const result = applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-1', action: 'add' });
    expect(result).toEqual({ ok: false, code: 'invalid', error: expect.stringContaining('PAN-1') });
  });

  it('returns not-found when from is not a node', () => {
    const doc = baseDoc({ nodes: [node({ issue: 'PAN-2' })] });
    const result = applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-2', action: 'add' });
    expect(result).toEqual({ ok: false, code: 'not-found', error: expect.stringContaining('PAN-1') });
  });

  it('returns not-found when to is not a node', () => {
    const doc = baseDoc({ nodes: [node({ issue: 'PAN-1' })] });
    const result = applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-2', action: 'add' });
    expect(result).toEqual({ ok: false, code: 'not-found', error: expect.stringContaining('PAN-2') });
  });

  it('rejects an edge between an epic and its own member (FR-30), either direction', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', isEpic: true }), node({ issue: 'PAN-2' })],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'contains', source: 'github-ref', confidence: 1 }],
    });
    expect(applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-2', action: 'add' }).ok).toBe(false);
    expect(applyDependencyEdit(doc, { from: 'PAN-2', to: 'PAN-1', action: 'add' }).ok).toBe(false);
    expect(doc.edges).toHaveLength(1);
  });
});

describe('applyDependencyEdit – dismiss', () => {
  it('replaces an existing edge with a dismissed operator edge', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1' }), node({ issue: 'PAN-2' })],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'ai-inferred', confidence: 0.9 }],
    });
    const result = applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-2', action: 'dismiss' });
    expect(result).toEqual({ ok: true });
    expect(doc.edges).toContainEqual({ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true });
  });

  it('returns not-found when no unblocks edge exists for the pair', () => {
    const doc = baseDoc({ nodes: [node({ issue: 'PAN-1' }), node({ issue: 'PAN-2' })] });
    const result = applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-2', action: 'dismiss' });
    expect(result).toEqual({ ok: false, code: 'not-found', error: expect.any(String) });
  });

  it('dismisses an existing operator edge in place', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1' }), node({ issue: 'PAN-2' })],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }],
    });
    applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-2', action: 'dismiss' });
    expect(doc.edges).toEqual([{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true }]);
  });
});

describe('applyDependencyEdit – remove', () => {
  it('deletes an existing operator edge', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1' }), node({ issue: 'PAN-2' })],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }],
    });
    const result = applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-2', action: 'remove' });
    expect(result).toEqual({ ok: true });
    expect(doc.edges).toEqual([]);
  });

  it('returns not-found with a hint to use dismiss when the pair has only a sequencer edge', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1' }), node({ issue: 'PAN-2' })],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'ai-inferred', confidence: 0.9 }],
    });
    const result = applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-2', action: 'remove' });
    expect(result).toEqual({
      ok: false,
      code: 'not-found',
      error: 'No operator dependency PAN-1 \u2192 PAN-2. Use dismiss to reject the sequencer\'s.',
    });
    expect(doc.edges).toHaveLength(1);
  });

  it('returns not-found when there is no edge at all for the pair', () => {
    const doc = baseDoc({ nodes: [node({ issue: 'PAN-1' }), node({ issue: 'PAN-2' })] });
    const result = applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-2', action: 'remove' });
    expect(result.ok).toBe(false);
  });
});

describe('applyDependencyEdit – invalid action', () => {
  it('rejects an action other than add, dismiss or remove', () => {
    const doc = baseDoc({ nodes: [node({ issue: 'PAN-1' }), node({ issue: 'PAN-2' })] });
    const result = applyDependencyEdit(doc, { from: 'PAN-1', to: 'PAN-2', action: 'frobnicate' });
    expect(result).toEqual({ ok: false, code: 'invalid', error: expect.any(String) });
  });

  it('rejects a missing from or to', () => {
    const doc = baseDoc({ nodes: [] });
    expect(applyDependencyEdit(doc, { to: 'PAN-2', action: 'add' }).ok).toBe(false);
    expect(applyDependencyEdit(doc, { from: 'PAN-1', action: 'add' }).ok).toBe(false);
  });
});

function docWithZone(nodeZones: unknown[] = []): SequenceDoc {
  return baseDoc({
    zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' }],
    nodes: [node({ issue: 'PAN-1', zones: nodeZones as SequenceNode['zones'] })],
  });
}

describe('applyZoneMembershipEdit – add / exclude (zone-membership-route.ac1)', () => {
  it('add stores an operator entry at confidence 1', () => {
    const doc = docWithZone();
    const result = applyZoneMembershipEdit(doc, { issueId: 'PAN-1', zone: 'dashboard-server', action: 'add' });
    expect(result).toEqual({ ok: true });
    expect(doc.nodes[0]?.zones).toEqual([{ zone: 'dashboard-server', source: 'operator', confidence: 1 }]);
  });

  it('exclude stores an operator entry with excluded: true', () => {
    const doc = docWithZone();
    const result = applyZoneMembershipEdit(doc, { issueId: 'PAN-1', zone: 'dashboard-server', action: 'exclude' });
    expect(result).toEqual({ ok: true });
    expect(doc.nodes[0]?.zones).toEqual([{ zone: 'dashboard-server', source: 'operator', confidence: 1, excluded: true }]);
  });

  it('replaces an existing operator entry for the zone rather than duplicating it', () => {
    const doc = docWithZone([{ zone: 'dashboard-server', source: 'operator', confidence: 1, excluded: true }]);
    applyZoneMembershipEdit(doc, { issueId: 'PAN-1', zone: 'dashboard-server', action: 'add' });
    expect(doc.nodes[0]?.zones).toEqual([{ zone: 'dashboard-server', source: 'operator', confidence: 1 }]);
  });

  it('never touches an ai-inferred entry for the same zone', () => {
    const doc = docWithZone([{ zone: 'dashboard-server', source: 'ai-inferred', confidence: 0.8 }]);
    applyZoneMembershipEdit(doc, { issueId: 'PAN-1', zone: 'dashboard-server', action: 'add' });
    expect(doc.nodes[0]?.zones).toContainEqual({ zone: 'dashboard-server', source: 'ai-inferred', confidence: 0.8 });
    expect(doc.nodes[0]?.zones).toContainEqual({ zone: 'dashboard-server', source: 'operator', confidence: 1 });
  });
});

describe('applyZoneMembershipEdit – clear (zone-membership-route.ac2)', () => {
  it('deletes the operator entry and preserves the ai-inferred entry for the same zone', () => {
    const doc = docWithZone([
      { zone: 'dashboard-server', source: 'operator', confidence: 1 },
      { zone: 'dashboard-server', source: 'ai-inferred', confidence: 0.8 },
    ]);
    const result = applyZoneMembershipEdit(doc, { issueId: 'PAN-1', zone: 'dashboard-server', action: 'clear' });
    expect(result).toEqual({ ok: true });
    expect(doc.nodes[0]?.zones).toEqual([{ zone: 'dashboard-server', source: 'ai-inferred', confidence: 0.8 }]);
  });

  it('returns not-found when there is no operator entry to clear', () => {
    const doc = docWithZone([{ zone: 'dashboard-server', source: 'ai-inferred', confidence: 0.8 }]);
    const result = applyZoneMembershipEdit(doc, { issueId: 'PAN-1', zone: 'dashboard-server', action: 'clear' });
    expect(result.ok).toBe(false);
    expect(doc.nodes[0]?.zones).toEqual([{ zone: 'dashboard-server', source: 'ai-inferred', confidence: 0.8 }]);
  });
});

describe('applyZoneMembershipEdit – not-found and invalid cases (zone-membership-route.ac3)', () => {
  it('returns not-found for an unknown issue', () => {
    const doc = docWithZone();
    const result = applyZoneMembershipEdit(doc, { issueId: 'PAN-9', zone: 'dashboard-server', action: 'add' });
    expect(result).toEqual({ ok: false, code: 'not-found', error: expect.stringContaining('PAN-9') });
  });

  it('returns not-found for an unknown zone', () => {
    const doc = docWithZone();
    const result = applyZoneMembershipEdit(doc, { issueId: 'PAN-1', zone: 'ghost-zone', action: 'add' });
    expect(result).toEqual({ ok: false, code: 'not-found', error: expect.stringContaining('ghost-zone') });
  });

  it('returns invalid for an epic', () => {
    const doc = baseDoc({
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' }],
      nodes: [node({ issue: 'PAN-1', isEpic: true })],
    });
    const result = applyZoneMembershipEdit(doc, { issueId: 'PAN-1', zone: 'dashboard-server', action: 'add' });
    expect(result).toEqual({ ok: false, code: 'invalid', error: 'PAN-1 is an epic; set zones on its children.' });
  });

  it('rejects an action other than add, exclude or clear', () => {
    const doc = docWithZone();
    const result = applyZoneMembershipEdit(doc, { issueId: 'PAN-1', zone: 'dashboard-server', action: 'frobnicate' });
    expect(result.ok).toBe(false);
  });
});

describe('applyZoneCatalogEdit – create (zone-catalog-route.ac1)', () => {
  it('stores an operator zone', () => {
    const doc = baseDoc({ nodes: [] });
    const result = applyZoneCatalogEdit(doc, { action: 'create', id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'] });
    expect(result).toEqual({ ok: true });
    expect(doc.zones).toEqual([{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }]);
  });

  it('returns conflict when the id already exists', () => {
    const doc = baseDoc({
      nodes: [],
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' }],
    });
    const result = applyZoneCatalogEdit(doc, { action: 'create', id: 'dashboard-server', title: 'New title', paths: ['src/**'] });
    expect(result).toEqual({ ok: false, code: 'conflict', error: expect.stringContaining('dashboard-server') });
  });

  it('returns invalid for a non-kebab-case id', () => {
    const doc = baseDoc({ nodes: [] });
    const result = applyZoneCatalogEdit(doc, { action: 'create', id: 'Not_Kebab', title: 'Bad', paths: ['src/**'] });
    expect(result).toEqual({ ok: false, code: 'invalid', error: expect.any(String) });
  });

  it('returns invalid for empty paths', () => {
    const doc = baseDoc({ nodes: [] });
    const result = applyZoneCatalogEdit(doc, { action: 'create', id: 'dashboard-server', title: 'Dashboard server', paths: [] });
    expect(result).toEqual({ ok: false, code: 'invalid', error: expect.any(String) });
  });

  it('returns invalid for a missing title', () => {
    const doc = baseDoc({ nodes: [] });
    const result = applyZoneCatalogEdit(doc, { action: 'create', id: 'dashboard-server', paths: ['src/**'] });
    expect(result.ok).toBe(false);
  });
});

describe('applyZoneCatalogEdit – update (zone-catalog-route.ac2)', () => {
  it('sets the new title and source operator on an ai-inferred zone', () => {
    const doc = baseDoc({
      nodes: [],
      zones: [{ id: 'dashboard-server', title: 'Old title', paths: ['src/dashboard/server/**'], source: 'ai-inferred' }],
    });
    const result = applyZoneCatalogEdit(doc, { action: 'update', id: 'dashboard-server', title: 'New title' });
    expect(result).toEqual({ ok: true });
    expect(doc.zones).toEqual([{ id: 'dashboard-server', title: 'New title', paths: ['src/dashboard/server/**'], source: 'operator' }]);
  });

  it('sets new paths without changing the title', () => {
    const doc = baseDoc({
      nodes: [],
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/old/**'], source: 'ai-inferred' }],
    });
    const result = applyZoneCatalogEdit(doc, { action: 'update', id: 'dashboard-server', paths: ['src/new/**'] });
    expect(result).toEqual({ ok: true });
    expect(doc.zones).toEqual([{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/new/**'], source: 'operator' }]);
  });

  it('the id never changes', () => {
    const doc = baseDoc({
      nodes: [],
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' }],
    });
    applyZoneCatalogEdit(doc, { action: 'update', id: 'dashboard-server', title: 'Renamed', paths: ['src/new/**'] });
    expect(doc.zones[0]?.id).toBe('dashboard-server');
  });

  it('returns not-found when the id does not exist', () => {
    const doc = baseDoc({ nodes: [] });
    const result = applyZoneCatalogEdit(doc, { action: 'update', id: 'ghost-zone', title: 'Anything' });
    expect(result).toEqual({ ok: false, code: 'not-found', error: expect.any(String) });
  });

  it('returns invalid when neither title nor paths is given', () => {
    const doc = baseDoc({
      nodes: [],
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' }],
    });
    const result = applyZoneCatalogEdit(doc, { action: 'update', id: 'dashboard-server' });
    expect(result.ok).toBe(false);
  });
});

describe('applyZoneCatalogEdit – delete (zone-catalog-route.ac3)', () => {
  it('removes the zone from the catalog', () => {
    const doc = baseDoc({
      nodes: [],
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }],
    });
    const result = applyZoneCatalogEdit(doc, { action: 'delete', id: 'dashboard-server' });
    expect(result).toEqual({ ok: true });
    expect(doc.zones).toEqual([]);
  });

  it('returns not-found when the id does not exist', () => {
    const doc = baseDoc({ nodes: [] });
    const result = applyZoneCatalogEdit(doc, { action: 'delete', id: 'ghost-zone' });
    expect(result).toEqual({ ok: false, code: 'not-found', error: expect.any(String) });
  });
});
