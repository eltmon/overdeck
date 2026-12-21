/**
 * PAN-6944 (xbrief-member-lint): finalize checks a plan's member keys and
 * release placement against the host membership record, never plan text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IssueMembers, ResolvedIssueMember } from '../../../../src/lib/workspace-manager/issue-members.js';

const host = vi.hoisted(() => ({
  record: null as IssueMembers | null,
  resolved: null as ResolvedIssueMember[] | null,
  home: 'checkout' as string | null,
  flag: true,
}));

vi.mock('../../../../src/lib/workspace-manager/issue-members.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/workspace-manager/issue-members.js')>();
  return {
    ...actual,
    readIssueMembersSync: vi.fn(() => host.record),
    resolveIssueMembers: vi.fn(() => (host.record ? host.resolved : null)),
    resolveIssueHome: vi.fn(() => {
      if (!host.home) throw new Error('no home');
      return { key: host.home, config: { name: host.home, path: `/repos/${host.home}` } };
    }),
    registeredMembersEnabled: vi.fn(() => host.flag),
  };
});

import { evaluatePlanFinalizeQualityGate } from '../../../../src/cli/commands/plan-finalize.js';
import { assertSpanningHomeWorkspace, resolvePlanMembershipContext } from '../../../../src/lib/xbrief/plan-membership.js';
import { assertPlanQuality, lintPlanQuality, PlanQualityLintError, type QualityIssue } from '../../../../src/lib/xbrief/quality-lint.js';
import type { XBriefDocument, XBriefItem } from '../../../../src/lib/xbrief/types.js';

const ISSUE = 'SVC-42';

function item(id: string, overrides: Partial<XBriefItem> = {}): XBriefItem {
  return {
    id,
    title: 'Implement behavior',
    status: 'pending',
    narrative: { Action: 'Implement the behavior with explicit files and verification steps' },
    subItems: [
      { id: `${id}.ac1`, title: 'Given a valid request then it returns success', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
      { id: `${id}.ac2`, title: 'The command rejects invalid requests with a clear error', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
    ],
    metadata: { requiresInspection: false, files_scope: [`src/${id}.ts`], files_scope_confidence: 'high', readiness: 'sequential' },
    ...overrides,
  };
}

function plan(items: XBriefItem[], memberProjects?: string[]): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-12-20T00:00:00Z' },
    plan: {
      id: ISSUE,
      title: 'Plan',
      status: 'proposed',
      metadata: { docsJustification: 'Fixture plan; docs coverage is exercised in its own suite' },
      ...(memberProjects ? { memberProjects } : {}),
      items,
      edges: [],
    },
  };
}

function member(key: string, state: 'ready' | 'preparing' = 'ready', path = `/repos/${key}`): ResolvedIssueMember {
  const entry = { key, repository: `github:acme/${key}`, defaultBranch: 'main', targetBranch: 'main', state, ...(state === 'ready' ? { baseSha: 'a'.repeat(40) } : {}) };
  return { key, config: { name: key, path } as ResolvedIssueMember['config'], checkout: path, entry, isHome: key === 'checkout' };
}

function spanning(...members: ResolvedIssueMember[]): void {
  host.resolved = members;
  host.record = { version: 1, issue: ISSUE, home: members[0]!.key, members: members.map(m => m.entry) };
}

/** Runs the finalize quality gate the way `pan plan finalize` does. */
function finalize(doc: XBriefDocument, qualityLint = true) {
  return evaluatePlanFinalizeQualityGate(doc, { qualityLint, issueId: ISSUE, members: resolvePlanMembershipContext(ISSUE, doc) });
}

function errorsOf(issues: QualityIssue[]): QualityIssue[] {
  return issues.filter(issue => issue.severity === 'error');
}

beforeEach(() => {
  host.record = null;
  host.resolved = null;
  host.home = 'checkout';
  host.flag = true;
});

describe('spanning plan member keys (xbrief-member-lint.ac1, ac2)', () => {
  it('accepts a plan whose memberProjects and repos match the ready members', () => {
    spanning(member('checkout'), member('deploy'));
    const result = finalize(plan([item('api', { repo: 'checkout' }), item('ship', { repo: 'deploy' })], ['checkout', 'deploy']));
    expect(errorsOf(result.issues)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('rejects foreign or missing repo', () => {
    spanning(member('checkout'), member('deploy'));
    const result = finalize(plan([
      item('api', { repo: 'checkout' }),
      item('ship', { repo: 'deploy' }),
      item('bill', { repo: 'billing' }),
      item('bare'),
    ], ['checkout', 'deploy']));
    expect(result.ok).toBe(false);
    const errors = errorsOf(result.issues);
    expect(errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: 'bill', rule: 'item-repo-foreign', message: expect.stringContaining('billing') }),
      expect.objectContaining({ itemId: 'bare', rule: 'item-repo-missing' }),
    ]));
    // The server-side promotion runs the same lint and refuses too.
    expect(() => assertPlanQuality(plan([item('bill', { repo: 'billing' })], ['checkout', 'deploy']), { issueId: ISSUE, members: resolvePlanMembershipContext(ISSUE) }))
      .toThrow(PlanQualityLintError);
  });

  it('rejects a repo that names a member still preparing', () => {
    spanning(member('checkout'), member('deploy'), member('billing', 'preparing'));
    const result = finalize(plan([item('api', { repo: 'checkout' }), item('ship', { repo: 'deploy' }), item('bill', { repo: 'billing' })], ['checkout', 'deploy']));
    expect(result.ok).toBe(false);
    expect(errorsOf(result.issues)).toEqual([expect.objectContaining({ itemId: 'bill', rule: 'item-repo-foreign' })]);
  });

  it('fails finalize naming a ready member with no actionable item', () => {
    spanning(member('checkout'), member('deploy'));
    const result = finalize(plan([
      item('api', { repo: 'checkout' }),
      item('dropped', { repo: 'deploy', status: 'cancelled' }),
    ], ['checkout', 'deploy']));
    expect(result.ok).toBe(false);
    expect(errorsOf(result.issues)).toEqual([
      expect.objectContaining({ rule: 'member-without-items', message: expect.stringContaining('deploy') }),
    ]);
  });

  it('requires memberProjects to equal the ready keys in host-record order', () => {
    spanning(member('checkout'), member('deploy'));
    for (const declared of [undefined, ['deploy', 'checkout'], ['checkout'], ['checkout', 'deploy', 'billing']]) {
      const result = finalize(plan([item('api', { repo: 'checkout' }), item('ship', { repo: 'deploy' })], declared));
      expect(result.ok).toBe(false);
      expect(errorsOf(result.issues)).toEqual([expect.objectContaining({ rule: 'member-projects-mismatch', message: expect.stringContaining('checkout, deploy') })]);
    }
  });

  it('never attaches a project from plan text', () => {
    const result = finalize(plan([item('api'), item('ship', { repo: 'deploy' })], ['checkout', 'deploy']));
    expect(result.ok).toBe(false);
    expect(errorsOf(result.issues).map(issue => issue.rule)).toEqual(['member-projects-unbacked', 'item-repo-foreign']);
  });
});

describe('same-issue release (xbrief-member-lint.ac3)', () => {
  it('fails finalize when a releasePrereq names the plan own issue', () => {
    spanning(member('checkout'), member('deploy'));
    const result = finalize(plan([
      item('api', { repo: 'checkout', releasePrereqs: [{ project: 'checkout', issue: 'svc-42', tag: 'v1.0.0' }] }),
      item('ship', { repo: 'deploy', releasePrereqs: [{ project: 'library', issue: 'LIB-7', tag: 'v2.4.0' }] }),
    ], ['checkout', 'deploy']));
    expect(result.ok).toBe(false);
    expect(errorsOf(result.issues)).toEqual([
      expect.objectContaining({ itemId: 'api', rule: 'release-same-issue', message: expect.stringContaining('same-issue release') }),
    ]);
  });
});

describe('ordinary single-repo plans (xbrief-member-lint.ac4)', () => {
  it('keeps the lint result of a plan without repo fields unchanged', () => {
    const doc = plan([item('a'), item('b')]);
    const before = lintPlanQuality(doc);
    expect(before).toEqual([]);
    expect(lintPlanQuality(doc, { issueId: ISSUE, members: resolvePlanMembershipContext(ISSUE, doc) })).toEqual(before);
    expect(finalize(doc)).toEqual({ ok: true, skipped: false, issues: before });
  });

  it('keeps a failing ordinary plan failing the same way', () => {
    const doc = plan([item('a', { subItems: [] })]);
    expect(lintPlanQuality(doc, { issueId: ISSUE, members: resolvePlanMembershipContext(ISSUE, doc) })).toEqual(lintPlanQuality(doc));
  });

  it('resolves an absent repo to the home and accepts a repo naming the home', () => {
    const doc = plan([item('a'), item('b', { repo: 'checkout' })], ['checkout']);
    expect(errorsOf(finalize(doc).issues)).toEqual([]);
  });

  it('fails a plan naming members when no membership was checked', () => {
    expect(errorsOf(lintPlanQuality(plan([item('a', { repo: 'deploy' })])))).toEqual([expect.objectContaining({ rule: 'members-unchecked' })]);
  });
});

describe('registered-members flag off (xbrief-member-lint.ac5)', () => {
  beforeEach(() => { host.flag = false; });

  it('rejects new memberProjects that no host record backs', () => {
    const result = finalize(plan([item('api', { repo: 'checkout' }), item('ship', { repo: 'deploy' })], ['checkout', 'deploy']));
    expect(result.ok).toBe(false);
    expect(errorsOf(result.issues)).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'members-flag-off', message: expect.stringContaining('OVERDECK_REGISTERED_MEMBERS') }),
    ]));
  });

  it('rejects memberProjects beyond the members the record lists', () => {
    spanning(member('checkout'), member('deploy'));
    const result = finalize(plan([item('api', { repo: 'checkout' }), item('ship', { repo: 'deploy' }), item('bill', { repo: 'billing' })], ['checkout', 'deploy', 'billing']));
    expect(result.ok).toBe(false);
    expect(errorsOf(result.issues).map(issue => issue.rule)).toContain('members-flag-off');
  });

  it('rejects new item releasePrereqs without a host record', () => {
    const result = finalize(plan([item('api', { releasePrereqs: [{ project: 'library', issue: 'LIB-7', tag: 'v2.4.0' }] })]));
    expect(result.ok).toBe(false);
    expect(errorsOf(result.issues)).toEqual([expect.objectContaining({ rule: 'release-flag-off' })]);
  });

  it('still rejects them when the quality lint is bypassed', () => {
    const result = finalize(plan([item('api', { releasePrereqs: [{ project: 'library', issue: 'LIB-7', tag: 'v2.4.0' }] })]), false);
    expect(result).toEqual({ ok: false, skipped: false, issues: [expect.objectContaining({ rule: 'release-flag-off' })] });
  });

  it('keeps an existing spanning plan backed by its record finalizing', () => {
    spanning(member('checkout'), member('deploy'));
    const result = finalize(plan([
      item('api', { repo: 'checkout' }),
      item('ship', { repo: 'deploy', releasePrereqs: [{ project: 'library', issue: 'LIB-7', tag: 'v2.4.0' }] }),
    ], ['checkout', 'deploy']));
    expect(errorsOf(result.issues)).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe('pinned home workspace for promotion', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'member-lint-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('refuses a spanning issue promoting outside its home workspace', () => {
    spanning(member('checkout', 'ready', join(root, 'checkout')), member('deploy', 'ready', join(root, 'deploy')));
    expect(() => assertSpanningHomeWorkspace(ISSUE, join(root, 'checkout', 'workspaces', 'feature-svc-42'))).not.toThrow();
    expect(() => assertSpanningHomeWorkspace(ISSUE, join(root, 'deploy', 'workspaces', 'feature-svc-42'))).toThrow(/home workspace/);
  });

  it('does nothing for an ordinary issue', () => {
    expect(() => assertSpanningHomeWorkspace(ISSUE, join(root, 'anywhere'))).not.toThrow();
  });
});
