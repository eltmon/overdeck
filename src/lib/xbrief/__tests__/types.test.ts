import { describe, expect, expectTypeOf, it } from 'vitest';
import { COMMITLESS_ITEM_KINDS, isCommitlessTask, resolveXBriefItemKind } from '../types.js';
import type { FilesScopeConfidence, ItemReadiness, XBriefItem, XBriefItemKind, XBriefItemMetadata } from '../types.js';

describe('xBRIEF item metadata types', () => {
  it('exposes swarm-contract metadata fields', () => {
    const metadata = {
      files_scope: ['src/lib/xbrief/types.ts'],
      files_scope_confidence: 'high',
      verify_commands: ['npm run typecheck'],
      expected_outputs: ['typecheck completes without errors'],
      readiness: 'ready',
      kind: 'docs',
    } satisfies XBriefItemMetadata;

    expectTypeOf(metadata.files_scope_confidence).toEqualTypeOf<FilesScopeConfidence>();
    expectTypeOf(metadata.readiness).toEqualTypeOf<ItemReadiness>();
    expectTypeOf(metadata.kind).toEqualTypeOf<XBriefItemKind>();
  });

  it('keeps item kind optional and defaults omitted kind to backend', () => {
    const metadata = {
      files_scope: ['src/lib/xbrief/types.ts'],
      files_scope_confidence: 'high',
      readiness: 'ready',
    } satisfies XBriefItemMetadata;

    expectTypeOf(metadata).toMatchTypeOf<XBriefItemMetadata>();
    expect(resolveXBriefItemKind(metadata)).toBe('backend');
  });
});

describe('isCommitlessTask (PAN-7128)', () => {
  const plan: { items: XBriefItem[] } = {
    items: [
      {
        id: 'study',
        title: 'Study',
        status: 'pending',
        metadata: { kind: 'research' },
        items: [{ id: 'study.ac1', title: 'Given x, then y', status: 'pending' }],
      },
      { id: 'probe', title: 'Probe', status: 'pending', metadata: { kind: 'spike' } },
      { id: 'pick', title: 'Pick', status: 'pending', metadata: { kind: 'decision' }, subItems: [{ id: 'ac1', title: 'Given a, then b', status: 'pending' }] },
    ],
  };

  it('lists research and decision as the commitless kinds', () => {
    expect(COMMITLESS_ITEM_KINDS).toEqual(['research', 'decision']);
  });

  it('returns true for a research item and its acceptance criterion (ac1)', () => {
    expect(isCommitlessTask(plan, 'study')).toBe(true);
    expect(isCommitlessTask(plan, 'study.ac1')).toBe(true);
    expect(isCommitlessTask(plan, 'pick')).toBe(true);
    expect(isCommitlessTask(plan, 'pick.ac1')).toBe(true);
  });

  it('returns false for a spike item and for ids not in the plan (ac2)', () => {
    expect(isCommitlessTask(plan, 'probe')).toBe(false);
    expect(isCommitlessTask(plan, 'missing')).toBe(false);
    expect(isCommitlessTask(plan, 'study.ac9')).toBe(false);
    expect(isCommitlessTask(plan, 'missing.ac1')).toBe(false);
  });
});
