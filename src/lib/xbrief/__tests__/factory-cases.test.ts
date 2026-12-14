import { describe, expect, it } from 'vitest';
import {
  applyScenarioPins,
  canonicalJson,
  collectScenarioRefs,
  lintPlanScenarioRefs,
  parseScenarioManifest,
  planScenarioPins,
  readCriterionScenarioRef,
  resolveScenario,
  scenarioDigest,
  scenarioPinKey,
  type TrustedManifestResult,
} from '../factory-cases.js';
import { parseXBriefDocument, serializeXBriefDocument } from '../io.js';
import { subItemsOf, type XBriefDocument, type XBriefSubItem } from '../types.js';
import { asPanSpecDocument } from '../../pan-dir/types.js';
import { checkPlanScenarios, type ScenarioGit } from '../factory-cases-load.js';

const BASE_COMMIT = 'a'.repeat(40);

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'checkout.guest-pays',
    title: 'Guest checkout pays by card',
    version: '3',
    expected: 'The confirmation page shows an order number and the card charge succeeds',
    owner: '@payments-team',
    criticality: 'critical',
    environment: 'staging-fixtures',
    runner: { path: 'tests/acceptance/checkout-guest.spec.ts' },
    ...overrides,
  };
}

function manifestText(entries: unknown[], version: unknown = 1): string {
  return JSON.stringify({ version, scenarios: entries });
}

function loaded(entries: unknown[]): TrustedManifestResult {
  const parsed = parseScenarioManifest(manifestText(entries));
  if (!parsed.ok) throw new Error(`fixture manifest invalid: ${parsed.errors.join('; ')}`);
  return { status: 'loaded', baseRef: 'origin/main', baseCommit: BASE_COMMIT, manifest: parsed.manifest };
}

function ac(id: string, metadata: Record<string, unknown> = {}): XBriefSubItem {
  return { id, title: `Given x, when y, then ${id} returns z`, status: 'pending', metadata: { kind: 'acceptance_criterion', ...metadata } };
}

function plan(items: Array<{ id: string; subs: XBriefSubItem[]; legacy?: boolean; status?: string }>, version = '0.8'): XBriefDocument {
  return {
    xBRIEFInfo: { version },
    plan: {
      id: 'pan-6512',
      title: 'Scenario plan',
      status: 'proposed',
      items: items.map(({ id, subs, legacy, status }) => ({
        id,
        title: `Item ${id}`,
        status: (status ?? 'pending') as never,
        ...(legacy ? { subItems: subs } : { items: subs }),
      })),
    },
  } as XBriefDocument;
}

function subMetadata(doc: XBriefDocument): unknown[] {
  return doc.plan.items.flatMap((item) => subItemsOf(item).map((sub) => sub.metadata));
}

describe('factory-cases', () => {
  it('cases applies the configured behavior', () => {
    const manifest = loaded([entry()]);
    const digest = scenarioDigest(entry());

    // (a) Old and new plans round-trip through serialize/parse and spec promotion with sub-item metadata intact.
    const oldPlan = plan([{ id: 'legacy', subs: [ac('legacy.ac1')], legacy: true }], '0.5');
    const newPlan = plan([{ id: 'checkout', subs: [ac('checkout.ac1', { scenario: 'checkout.guest-pays', scenarioDigest: digest })] }]);
    for (const doc of [oldPlan, newPlan]) {
      const roundTripped = parseXBriefDocument(serializeXBriefDocument(doc), 'test');
      expect(subMetadata(roundTripped)).toEqual(subMetadata(doc));
      expect(subMetadata(asPanSpecDocument(roundTripped, 'proposed'))).toEqual(subMetadata(doc));
    }
    expect(collectScenarioRefs(oldPlan)).toEqual([]);
    expect(collectScenarioRefs(newPlan)).toEqual([
      { itemId: 'checkout', subItemId: 'checkout.ac1', ref: { id: 'checkout.guest-pays', digest, valid: true } },
    ]);

    // (b) Candidate-supplied fields beside metadata.scenario are ignored; values come from the manifest.
    const tampered = ac('checkout.ac1', {
      scenario: 'checkout.guest-pays',
      criticality: 'low',
      expected: 'x',
      runner: { path: 'evil.sh' },
      owner: 'me',
    });
    const resolution = resolveScenario({ scenario: readCriterionScenarioRef(tampered) }, manifest);
    expect(resolution).toEqual({
      status: 'pinned',
      digest,
      baseCommit: BASE_COMMIT,
      scenario: {
        id: 'checkout.guest-pays',
        title: 'Guest checkout pays by card',
        version: '3',
        expected: 'The confirmation page shows an order number and the card charge succeeds',
        owner: '@payments-team',
        criticality: 'critical',
        environment: 'staging-fixtures',
        runner: { path: 'tests/acceptance/checkout-guest.spec.ts' },
      },
    });

    // (c) A blank owner is unknown/missing-owner.
    const blankOwner = resolveScenario({ scenario: { id: 'checkout.guest-pays', valid: true } }, loaded([entry({ owner: '  ' })]));
    expect(blankOwner).toMatchObject({ status: 'unknown', reason: 'missing-owner', scenarioId: 'checkout.guest-pays' });

    // (d) A pin taken before the entry's version field changed is unknown/changed.
    const bumped = loaded([entry({ version: '4' })]);
    expect(resolveScenario({ scenario: { id: 'checkout.guest-pays', digest, valid: true } }, bumped))
      .toMatchObject({ status: 'unknown', reason: 'changed' });

    // AC-4: manifest rejections.
    const rejected = [
      manifestText([entry(), entry()]),
      manifestText([entry({ runner: { path: '../x' } })]),
      manifestText([entry({ runner: { path: '/abs' } })]),
      manifestText([entry({ runner: { path: '.overdeck/x' } })]),
      manifestText([entry({ runner: { path: '-x' } })]),
      manifestText([entry({ criticality: 'urgent' })]),
      manifestText([entry()], 2),
    ];
    for (const raw of rejected) expect(parseScenarioManifest(raw).ok).toBe(false);
    const pathRef = plan([{ id: 'checkout', subs: [ac('checkout.ac1', { scenario: 'tests/run.sh' })] }]);
    expect(lintPlanScenarioRefs(pathRef, manifest).map((issue) => issue.rule)).toContain('scenario-ref-invalid');
  });

  it('resolves every problem to unknown and never to a pass', () => {
    const manifest = loaded([entry()]);
    const valid = { id: 'checkout.guest-pays', valid: true };

    expect(resolveScenario({}, manifest)).toEqual({ status: 'none' });
    expect(resolveScenario({ scenario: { id: 'checkout.absent', valid: true } }, manifest))
      .toMatchObject({ status: 'unknown', reason: 'not-found', scenarioId: 'checkout.absent' });
    expect(resolveScenario({ scenario: { id: 'tests/run.sh', valid: false } }, manifest))
      .toMatchObject({ status: 'unknown', reason: 'invalid-ref' });
    expect(resolveScenario({ scenario: valid }, { status: 'absent', baseRef: 'origin/main', baseCommit: BASE_COMMIT }))
      .toMatchObject({ status: 'unknown', reason: 'no-manifest' });
    expect(resolveScenario({ scenario: valid }, { status: 'unavailable', reason: 'no-base-ref', detail: 'no ref' }))
      .toMatchObject({ status: 'unknown', reason: 'manifest-unavailable' });
    expect(resolveScenario({ scenario: valid }, { status: 'invalid', baseRef: 'origin/main', baseCommit: BASE_COMMIT, errors: ['bad'] }))
      .toMatchObject({ status: 'unknown', reason: 'manifest-invalid' });
    expect(resolveScenario({ scenario: valid }, loaded([entry({ owner: undefined })])))
      .toMatchObject({ status: 'unknown', reason: 'missing-owner' });

    const statuses = new Set(['none', 'pinned', 'unknown']);
    for (const result of [resolveScenario({ scenario: valid }, manifest), resolveScenario({}, manifest)]) {
      expect(statuses.has(result.status)).toBe(true);
    }
  });

  it('accepts a valid manifest and rejects malformed ones', () => {
    const ok = parseScenarioManifest(manifestText([entry({ extra: { b: 1, a: [2, 1] } })]));
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.manifest.entries[0].digest).toBe(scenarioDigest(entry({ extra: { a: [2, 1], b: 1 } })));
      expect(ok.manifest.entries[0].digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
    expect(parseScenarioManifest(manifestText([])).ok).toBe(true);
    expect(parseScenarioManifest('{ not json').ok).toBe(false);
    expect(parseScenarioManifest(JSON.stringify({ version: 1 })).ok).toBe(false);
    expect(parseScenarioManifest(manifestText([entry({ id: 'Bad/ID' })])).ok).toBe(false);
    expect(parseScenarioManifest(manifestText([entry({ expected: '' })])).ok).toBe(false);
    expect(parseScenarioManifest(manifestText([entry({ runner: { path: 'a/../b' } })])).ok).toBe(false);
    expect(parseScenarioManifest(manifestText([entry({ runner: { path: 'a//b' } })])).ok).toBe(false);
    expect(parseScenarioManifest(manifestText([entry({ runner: { path: 'workspaces/x' } })])).ok).toBe(false);
    expect(parseScenarioManifest(manifestText([entry({ runner: { path: '.git/hooks/x' } })])).ok).toBe(false);
    expect(parseScenarioManifest(manifestText([entry({ owner: 7 })])).ok).toBe(false);
    const missingOwner = parseScenarioManifest(manifestText([entry({ owner: undefined })]));
    expect(missingOwner.ok && missingOwner.manifest.entries[0].scenario.owner).toBeNull();
  });

  it('canonicalJson sorts keys recursively and keeps array order', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
    expect(scenarioDigest({ b: 1, a: 2 })).toBe(scenarioDigest({ a: 2, b: 1 }));
  });

  it('reports manifest-level problems once per plan and skips inactive items', () => {
    const doc = plan([
      { id: 'one', subs: [ac('one.ac1', { scenario: 'checkout.guest-pays' }), ac('one.ac2', { scenario: 'checkout.other' })] },
      { id: 'gone', subs: [ac('gone.ac1', { scenario: 'tests/run.sh' })], status: 'cancelled' },
    ]);
    const absent = lintPlanScenarioRefs(doc, { status: 'absent', baseRef: 'origin/main', baseCommit: BASE_COMMIT });
    expect(absent).toEqual([expect.objectContaining({ itemId: null, rule: 'scenario-manifest-missing', severity: 'error' })]);
    expect(lintPlanScenarioRefs(doc, { status: 'invalid', baseRef: 'origin/main', baseCommit: BASE_COMMIT, errors: ['e1', 'e2'] }))
      .toEqual([expect.objectContaining({ itemId: null, rule: 'scenario-manifest-invalid', message: expect.stringContaining('e1; e2') })]);
    expect(lintPlanScenarioRefs(doc, { status: 'unavailable', reason: 'git-failed', detail: 'boom' }).map((issue) => issue.rule))
      .toEqual(['scenario-manifest-unavailable']);

    const issues = lintPlanScenarioRefs(doc, loaded([entry()]));
    expect(issues).toEqual([expect.objectContaining({ itemId: 'one', rule: 'scenario-unknown', message: expect.stringContaining('one.ac2') })]);
    expect(lintPlanScenarioRefs(plan([{ id: 'x', subs: [ac('x.ac1')] }]), { status: 'unavailable', reason: 'no-base-ref', detail: '' })).toEqual([]);

    const stale = plan([{ id: 'one', subs: [ac('one.ac1', { scenario: 'checkout.guest-pays', scenarioDigest: 'sha256:old' })] }]);
    const changed = lintPlanScenarioRefs(stale, loaded([entry()]));
    expect(changed.map((issue) => issue.rule)).toEqual(['scenario-changed']);
    expect(changed[0].message).toContain('Delete metadata.scenarioDigest');
    expect(lintPlanScenarioRefs(stale, loaded([entry({ owner: '' })])).map((issue) => issue.rule)).toEqual(['scenario-owner-missing']);
  });

  it('pins each sub-item by its parent item, never overwrites a pin and never mutates the input', () => {
    const other = entry({ id: 'search.finds-item', title: 'Search', runner: { path: 'tests/acceptance/search.spec.ts' } });
    const manifest = loaded([entry(), other]);
    const existing = 'sha256:' + 'b'.repeat(64);
    const doc = plan([
      { id: 'checkout', subs: [ac('shared.ac1', { scenario: 'checkout.guest-pays' })] },
      { id: 'search', subs: [ac('shared.ac1', { scenario: 'search.finds-item' }), ac('search.ac2', { scenario: 'search.finds-item', scenarioDigest: existing })] },
      { id: 'plain', subs: [ac('plain.ac1')] },
    ]);
    const before = structuredClone(doc);

    const pins = planScenarioPins(doc, manifest);
    expect([...pins.entries()]).toEqual([
      [scenarioPinKey('checkout', 'shared.ac1'), scenarioDigest(entry())],
      [scenarioPinKey('search', 'shared.ac1'), scenarioDigest(other)],
    ]);
    pins.set(scenarioPinKey('search', 'search.ac2'), 'sha256:overwrite');

    const pinned = applyScenarioPins(doc, pins);
    expect(doc).toEqual(before);
    expect(pinned).not.toBe(doc);
    const meta = subMetadata(pinned) as Array<Record<string, unknown>>;
    expect(meta[0].scenarioDigest).toBe(scenarioDigest(entry()));
    expect(meta[1].scenarioDigest).toBe(scenarioDigest(other));
    expect(meta[2].scenarioDigest).toBe(existing);
    expect(meta[3]).toEqual({ kind: 'acceptance_criterion' });

    expect(planScenarioPins(pinned, manifest).size).toBe(0);
    expect(applyScenarioPins(doc, new Map())).toEqual(doc);
  });

  it('reads references without throwing on bad values', () => {
    expect(readCriterionScenarioRef(ac('a'))).toBeUndefined();
    expect(readCriterionScenarioRef({ id: 'a', title: 't', status: 'pending' })).toBeUndefined();
    expect(readCriterionScenarioRef(ac('a', { scenario: 42 }))).toEqual({ id: '42', valid: false });
    expect(readCriterionScenarioRef(ac('a', { scenario: 'ok.id', scenarioDigest: 'sha256:x' }))).toEqual({ id: 'ok.id', digest: 'sha256:x', valid: true });
  });

  it('cases preserves state on refusal or retry', async () => {
    const oid = 'd'.repeat(40);
    const countingDeps = (raw: string) => {
      const calls = { git: 0, planHome: 0, baseBranch: 0 };
      const git: ScenarioGit = async (_repoRoot, args) => {
        calls.git++;
        if (args[0] === 'rev-parse') return `${BASE_COMMIT}\n`;
        if (args[0] === 'ls-tree') return `100644 blob ${oid}\t.pan/scenarios.json\0`;
        if (args[0] === 'cat-file' && args[1] === '-s') return `${Buffer.byteLength(raw)}\n`;
        if (args[0] === 'cat-file' && args[1] === 'blob') return raw;
        throw new Error(`unexpected git ${args.join(' ')}`);
      };
      const deps = {
        git,
        planHome: (path: string) => { calls.planHome++; return path; },
        baseBranch: () => { calls.baseBranch++; return 'main'; },
      };
      return { calls, deps };
    };
    const other = entry({ id: 'search.finds-item', runner: { path: 'tests/acceptance/search.spec.ts' } });

    // (a) Control: a plan with no references touches nothing and returns the identical object.
    const control = countingDeps(manifestText([entry()]));
    const legacy = plan([{ id: 'plain', subs: [ac('plain.ac1')] }]);
    const untouched = await checkPlanScenarios('/workspace', legacy, control.deps);
    expect(control.calls).toEqual({ git: 0, planHome: 0, baseBranch: 0 });
    expect(untouched).toEqual({ issues: [], doc: legacy, pins: new Map(), manifest: null });
    expect(untouched.doc).toBe(legacy);

    // (b) Refusal: an invalid manifest returns errors, empty pins and an unmodified doc.
    const refs = plan([{ id: 'checkout', subs: [ac('checkout.ac1', { scenario: 'checkout.guest-pays' }), ac('checkout.ac2', { scenario: 'search.finds-item' })] }]);
    const snapshot = structuredClone(refs);
    const refused = await checkPlanScenarios('/workspace', refs, countingDeps(manifestText([entry(), entry()])).deps);
    expect(refused.issues.map((issue) => issue.rule)).toEqual(['scenario-manifest-invalid']);
    expect(refused.pins.size).toBe(0);
    expect(refused.doc).toEqual(snapshot);
    expect(refs).toEqual(snapshot);

    // (c) Retry: the first run pins both references; the second run on its output pins nothing and changes nothing.
    const first = countingDeps(manifestText([entry(), other]));
    const pinned = await checkPlanScenarios('/workspace', refs, first.deps);
    expect(pinned.issues).toEqual([]);
    expect(pinned.pins.size).toBe(2);
    expect(first.calls.git).toBe(4);
    expect(refs).toEqual(snapshot);

    const second = countingDeps(manifestText([entry(), other]));
    const repeated = await checkPlanScenarios('/workspace', pinned.doc, second.deps);
    expect(second.calls.git).toBe(4);
    expect(repeated.issues).toEqual([]);
    expect(repeated.pins.size).toBe(0);
    expect(repeated.doc).toEqual(pinned.doc);
  });

  it('documented example digest', () => {
    // The literal is printed in features/planning.mdx ("Link criteria to protected scenarios"); keep both in step.
    const documentedEntry = {
      id: 'checkout.guest-pays',
      title: 'Guest checkout pays by card',
      version: '3',
      expected: 'The confirmation page shows an order number and the card charge succeeds',
      owner: '@payments-team',
      criticality: 'critical',
      environment: 'staging-fixtures',
      runner: { path: 'tests/acceptance/checkout-guest.spec.ts' },
    };
    expect(scenarioDigest(documentedEntry)).toBe('sha256:1feab423d978c3e2c3990138e34fddccfe1886da2978b67da37b00a48f7eaf91');
  });

  it('reads hostile metadata shapes without throwing (CodeRabbit 4907288740)', () => {
    const hostile = ac('a', { scenario: { toString: null }, scenarioDigest: { toString: null } });
    const ref = readCriterionScenarioRef(hostile);
    expect(ref).toEqual({ id: '[object]', digest: '<non-string [object]>', valid: false });
    expect(readCriterionScenarioRef(ac('a', { scenario: 'checkout.guest-pays', scenarioDigest: 7 }))?.digest).toBe('<non-string 7>');
    const doc = plan([{ id: 'one', subs: [hostile] }]);
    expect(lintPlanScenarioRefs(doc, loaded([entry()])).map((issue) => issue.rule)).toEqual(['scenario-ref-invalid']);
  });

  it('refuses duplicate criterion IDs under one item instead of pinning them (CodeRabbit 4907288744)', () => {
    const other = entry({ id: 'search.finds-item', runner: { path: 'tests/acceptance/search.spec.ts' } });
    const manifest = loaded([entry(), other]);
    const doc = plan([
      { id: 'one', subs: [ac('dup.ac1', { scenario: 'checkout.guest-pays' }), ac('dup.ac1', { scenario: 'search.finds-item' })] },
      { id: 'two', subs: [ac('dup.ac1', { scenario: 'search.finds-item' })] },
    ]);

    const issues = lintPlanScenarioRefs(doc, manifest);
    expect(issues).toEqual([expect.objectContaining({ itemId: 'one', rule: 'scenario-ref-duplicate', severity: 'error' })]);
    expect([...planScenarioPins(doc, manifest).keys()]).toEqual([scenarioPinKey('two', 'dup.ac1')]);

    const sharedWithPlain = plan([{ id: 'one', subs: [ac('dup.ac1', { scenario: 'checkout.guest-pays' }), ac('dup.ac1')] }]);
    expect(lintPlanScenarioRefs(sharedWithPlain, manifest).map((issue) => issue.rule)).toEqual(['scenario-ref-duplicate']);
    const stamped = applyScenarioPins(sharedWithPlain, new Map([[scenarioPinKey('one', 'dup.ac1'), scenarioDigest(entry())]]));
    expect(subMetadata(stamped)).toEqual([
      { kind: 'acceptance_criterion', scenario: 'checkout.guest-pays', scenarioDigest: scenarioDigest(entry()) },
      { kind: 'acceptance_criterion' },
    ]);
  });
});
