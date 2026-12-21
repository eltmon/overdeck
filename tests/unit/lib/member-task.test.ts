/**
 * PAN-6944: tasks of an issue that spans registered projects. A plan names its member keys in
 * `plan.memberProjects` and each task's repo in `item.repo`; child criteria inherit the parent repo.
 */
import { describe, expect, it } from 'vitest';
import { parseXBriefDocument, serializeXBriefDocument } from '../../../src/lib/xbrief/io.js';
import { planDigest } from '../../../src/lib/xbrief/plan-digest.js';
import { repoForTaskId, type XBriefDocument } from '../../../src/lib/xbrief/types.js';

/** A single-project plan; its digest is pinned to the value from before PAN-6944. */
function legacyPlan(): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8', created: '2026-12-20T00:00:00Z' },
    plan: {
      id: 'SVC-42',
      title: 'Ship staging',
      status: 'approved',
      items: [
        {
          id: 'enable',
          title: 'Enable staging',
          status: 'pending',
          items: [{ id: 'enable.ac1', title: 'Staging answers', status: 'pending', metadata: { kind: 'acceptance_criterion' } }],
        },
        { id: 'docs', title: 'Document staging', status: 'pending' },
      ],
      edges: [{ from: 'enable', to: 'docs', type: 'blocks' }],
    },
  };
}

const LEGACY_DIGEST = 'a97af3c129d2772cbd561a28f211add04c311fec42244ccd8aa92b67307bafab';

function spanningPlan(enableRepo: string): XBriefDocument {
  const doc = legacyPlan();
  doc.plan.memberProjects = ['service', 'deploy'];
  doc.plan.items[0]!.repo = enableRepo;
  doc.plan.items[0]!.releasePrereqs = [{ project: 'library', issue: 'LIB-7', tag: 'v2.4.0' }];
  doc.plan.items[1]!.repo = 'service';
  return doc;
}

describe('member task', () => {
  it('round trips member keys', () => {
    const doc = spanningPlan('deploy');
    const raw = serializeXBriefDocument(doc);
    const parsed = parseXBriefDocument(raw, 'fixture');

    expect(parsed).toEqual(doc);
    expect(serializeXBriefDocument(parsed)).toBe(raw);
    expect(parsed.plan.memberProjects).toEqual(['service', 'deploy']);
    expect(parsed.plan.items.map((item) => item.repo)).toEqual(['deploy', 'service']);
    expect(parsed.plan.items[0]!.items![0]).not.toHaveProperty('repo');

    expect(repoForTaskId(parsed.plan, 'enable')).toBe('deploy');
    expect(repoForTaskId(parsed.plan, 'enable.ac1')).toBe('deploy');
    expect(repoForTaskId(parsed.plan, 'docs')).toBe('service');
    expect(repoForTaskId(parsed.plan, 'missing')).toBeNull();
    expect(repoForTaskId(parsed.plan, 'enable.ac9')).toBeNull();
    expect(repoForTaskId(legacyPlan().plan, 'enable.ac1')).toBeUndefined();
  });

  it('changes the plan digest when an item repo changes', () => {
    expect(planDigest(spanningPlan('deploy'))).not.toBe(planDigest(spanningPlan('service')));
  });

  it('keeps the digest of a plan without member fields', () => {
    expect(planDigest(legacyPlan())).toBe(LEGACY_DIGEST);
    expect(planDigest(parseXBriefDocument(serializeXBriefDocument(legacyPlan()), 'fixture'))).toBe(LEGACY_DIGEST);
  });
});
