import { describe, expect, it } from 'vitest';
import { lintPlanQuality, OBSERVABLE_TERMS, PLACEHOLDER_AC_PATTERNS, DOCS_ONLY_AC_PATTERNS, VAGUE_AC_PATTERNS, PROJECTED_SURFACE_MAX_FILES, PROJECTED_SURFACE_MAX_SUBSYSTEMS } from '../quality-lint.js';
import type { XBriefDocument, XBriefItem } from '../types.js';
import type { QualityIssue, QualityLintOptions } from '../quality-lint.js';

// Moved here from src/lib/xbrief/quality-lint.ts, which no production code called (PAN-3958 CH-8).
function qualityLintErrors(doc: XBriefDocument, options: QualityLintOptions = {}): QualityIssue[] {
  return lintPlanQuality(doc, options).filter(issue => issue.severity === 'error');
}

function ac(id: string, title: string) {
  return {
    id,
    title,
    status: 'pending' as const,
    metadata: { kind: 'acceptance_criterion' },
  };
}

function item(overrides: Partial<XBriefItem> = {}): XBriefItem {
  const id = overrides.id ?? 'item-1';
  const defaultMetadata = {
    requiresInspection: false,
    files_scope: [`src/${id}.ts`],
    files_scope_confidence: 'high' as const,
    readiness: 'sequential' as const,
  };

  return {
    id,
    title: 'Implement behavior',
    status: 'pending',
    narrative: { Action: 'Implement the behavior with explicit files and verification steps' },
    subItems: [
      ac(`${id}.ac1`, 'Given a valid request then it returns success'),
      ac(`${id}.ac2`, 'The command rejects invalid requests with a clear error'),
    ],
    ...overrides,
    metadata: {
      ...defaultMetadata,
      ...(overrides.metadata ?? {}),
    },
  };
}

function doc(items: XBriefItem[], planMetadata: Record<string, unknown> = { docsJustification: 'Fixture plan; docs coverage is exercised in its own suite' }): XBriefDocument {
  return {
    xBRIEFInfo: {
      version: '0.5',
      created: '2026-06-12T00:00:00Z',
    },
    plan: {
      id: 'PAN-1788',
      title: 'Plan',
      status: 'proposed',
      metadata: planMetadata,
      items,
      edges: [],
    },
  };
}

function rulesFor(items: XBriefItem[]): string[] {
  return lintPlanQuality(doc(items)).map(issue => issue.rule);
}

describe('lintPlanQuality story quality', () => {
  it('exports the PRD pattern constants', () => {
    expect(PLACEHOLDER_AC_PATTERNS).toEqual(['acceptance criteria for', 'copy from parent', 'copy from specification', 'placeholder', 'refine from parent', 'tbd', 'to be defined', 'to refine', 'todo']);
    expect(DOCS_ONLY_AC_PATTERNS).toEqual(['docs updated', 'documentation updated', 'readme updated', 'update docs', 'update documentation', 'update readme']);
    expect(VAGUE_AC_PATTERNS).toEqual(['displays a message', 'handles errors', 'is implemented', 'is updated', 'passes tests', 'shows a message', 'updates the ui', 'works as expected', 'make it work', 'implement the feature', 'change the code', 'update the code']);
    expect(OBSERVABLE_TERMS).toEqual(['blocks', 'creates', 'deletes', 'displays', 'emits', 'fails', 'persists', 'records', 'redirects', 'rejects', 'renders', 'returns', 'saves', 'shows', 'stores', 'updates', 'validates', 'exits', 'prints', 'logs', 'throws', 'spawns', 'opens', 'closes', 'sends', 'receives', 'resolves', 'refuses', 'marks', 'syncs', 'commits', 'pushes', 'accepts', 'applies', 'collapses', 'contains', 'covers', 'defaults to', 'falls back', 'preserves', 'produces', 'passes', 'respects', 'routes', 'survives', 'wins', 'when ', 'given ', 'then ']); // PAN-1796 expansion
  });

  it('flags missing ACs', () => {
    expect(rulesFor([item({ subItems: [] })])).toContain('ac-missing');
  });

  it('applies AC rules equivalently to v0.6 items children', () => {
    const legacy = rulesFor([item({
      subItems: [
        ac('item-1.ac1', 'Feature works as expected'),
        ac('item-1.ac2', 'Given input then it returns output'),
      ],
    })]);
    const current = rulesFor([item({
      subItems: undefined,
      items: [
        ac('item-1.ac1', 'Feature works as expected'),
        ac('item-1.ac2', 'Given input then it returns output'),
      ],
    })]);

    expect(current).toEqual(legacy);
  });

  it('flags 1 AC without justification', () => {
    expect(rulesFor([item({ subItems: [ac('item-1.ac1', 'Given input then it returns output')] })])).toContain('ac-count');
  });

  it('accepts 1 AC with acJustification', () => {
    expect(rulesFor([item({
      metadata: { requiresInspection: false, acJustification: 'One observable end-to-end criterion covers the full change.' },
      subItems: [ac('item-1.ac1', 'Given input then it returns output')],
    })])).not.toContain('ac-count');
  });

  it('flags "works as expected"', () => {
    expect(rulesFor([item({ subItems: [ac('item-1.ac1', 'Feature works as expected'), ac('item-1.ac2', 'Given input then it returns output')] })])).toContain('ac-banned-phrase');
  });

  it('flags docs-only AC', () => {
    expect(rulesFor([item({ subItems: [ac('item-1.ac1', 'Docs updated for the new behavior'), ac('item-1.ac2', 'Given input then it returns output')] })])).toContain('ac-banned-phrase');
  });

  it('flags AC with no observable term', () => {
    expect(rulesFor([item({ subItems: [ac('item-1.ac1', 'The new behavior follows the selected approach'), ac('item-1.ac2', 'Given input then it returns output')] })])).toContain('ac-not-observable');
  });

  it('accepts Given/When/Then AC', () => {
    expect(rulesFor([item({ subItems: [ac('item-1.ac1', 'Given a valid request when submitted then it returns success'), ac('item-1.ac2', 'The command rejects invalid requests with a clear error')] })])).not.toContain('ac-not-observable');
  });

  it('accepts 3 observable ACs', () => {
    expect(lintPlanQuality(doc([item({
      subItems: [
        ac('item-1.ac1', 'Valid requests returns success'),
        ac('item-1.ac2', 'The command rejects invalid requests with a clear error'),
        ac('item-1.ac3', 'The change emits an audit record'),
      ],
    })]))).toEqual([]);
  });

  it('flags thin Action narrative', () => {
    expect(rulesFor([item({ narrative: { Action: 'Do it' } })])).toContain('action-too-thin');
  });

  it('skips cancelled items', () => {
    expect(lintPlanQuality(doc([item({
      status: 'cancelled',
      narrative: { Action: '' },
      subItems: [],
    })]))).toEqual([]);
  });
});

describe('lintPlanQuality dispatch metadata', () => {
  it('errors when required dispatch metadata is missing', () => {
    const candidate = item();
    candidate.metadata = { requiresInspection: false };

    expect(lintPlanQuality(doc([candidate]))).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: 'item-1', rule: 'files-scope-missing', severity: 'error' }),
      expect.objectContaining({ itemId: 'item-1', rule: 'files-scope-confidence-missing', severity: 'error' }),
      expect.objectContaining({ itemId: 'item-1', rule: 'readiness-missing', severity: 'error' }),
    ]));
  });

  it('allows files_scope [] for a decision item but not for a backend item (PAN-7128)', () => {
    const issues = lintPlanQuality(doc([
      item({ id: 'decide', metadata: { files_scope: [], kind: 'decision' } }),
      item({ id: 'build', metadata: { files_scope: [], kind: 'backend' } }),
      item({ id: 'unset', metadata: { files_scope: undefined, kind: 'research' } }),
    ]));

    const missing = issues.filter(issue => issue.rule === 'files-scope-missing').map(issue => issue.itemId);
    expect(missing).toEqual(['build', 'unset']);
  });

  it('errors on broad files_scope declarations', () => {
    const issues = lintPlanQuality(doc([
      item({ metadata: { files_scope: ['src/**', 'src', '*.ts'] } }),
    ]));

    expect(issues.filter(issue => issue.rule === 'files-scope-broad')).toEqual([
      expect.objectContaining({ itemId: 'item-1', severity: 'error' }),
      expect.objectContaining({ itemId: 'item-1', severity: 'error' }),
      expect.objectContaining({ itemId: 'item-1', severity: 'error' }),
    ]);
  });

  it('accepts known extensionless names without a scopeKind lookup (PAN-6955)', () => {
    const issues = lintPlanQuality(doc([
      item({ metadata: { files_scope: ['Makefile', 'docker/x/Dockerfile'] } }),
    ]));

    expect(issues.filter(issue => issue.rule === 'files-scope-broad')).toEqual([]);
  });

  it('accepts an unknown extensionless name when the lookup says file (PAN-6955)', () => {
    const issues = lintPlanQuality(doc([
      item({ metadata: { files_scope: ['hooks/stop-hook'] } }),
    ]), { scopeKind: () => 'file' });

    expect(issues.filter(issue => issue.rule === 'files-scope-broad')).toEqual([]);
  });

  it('errors when the lookup says directory, even for a known name (PAN-6955)', () => {
    const issues = lintPlanQuality(doc([
      item({ metadata: { files_scope: ['src', 'BUILD'] } }),
    ]), { scopeKind: () => 'directory' });

    expect(issues.filter(issue => issue.rule === 'files-scope-broad')).toEqual([
      expect.objectContaining({ itemId: 'item-1', severity: 'error' }),
      expect.objectContaining({ itemId: 'item-1', severity: 'error' }),
    ]);
  });

  it('names the glob to write for a missing unknown-name entry (PAN-6955)', () => {
    const nested = lintPlanQuality(doc([
      item({ metadata: { files_scope: ['hooks/new-hook'] } }),
    ]));
    expect(nested.filter(issue => issue.rule === 'files-scope-broad')).toEqual([
      expect.objectContaining({ itemId: 'item-1', message: expect.stringContaining('hooks/new-hook*') }),
    ]);

    const rootLevel = lintPlanQuality(doc([
      item({ metadata: { files_scope: ['new-hook'] } }),
    ]));
    expect(rootLevel.filter(issue => issue.rule === 'files-scope-broad')).toEqual([
      expect.objectContaining({ itemId: 'item-1', message: expect.stringContaining('./new-hook*') }),
    ]);
  });

  it('passes the item repo to the scopeKind lookup (PAN-6955)', () => {
    const calls: Array<[string, string | undefined]> = [];
    const issues = lintPlanQuality(doc([
      item({ repo: 'member-a', metadata: { files_scope: ['hooks/stop-hook'] } }),
    ]), {
      scopeKind: (scope, repo) => {
        calls.push([scope, repo]);
        return 'file';
      },
    });

    expect(issues.filter(issue => issue.rule === 'files-scope-broad')).toEqual([]);
    expect(calls).toEqual([['hooks/stop-hook', 'member-a']]);
  });

  it('still accepts a dotted directory and an existing-file glob without calling scopeKind (PAN-6955)', () => {
    const issues = lintPlanQuality(doc([
      item({ metadata: { files_scope: ['.husky', './Makefile*'] } }),
    ]));

    expect(issues.filter(issue => issue.rule === 'files-scope-broad')).toEqual([]);
  });

  it('errors when readiness ready uses low confidence scope', () => {
    expect(lintPlanQuality(doc([
      item({ metadata: { readiness: 'ready', files_scope_confidence: 'low' } }),
    ]))).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: 'item-1', rule: 'ready-low-confidence', severity: 'error' }),
    ]));
  });

  it('warns when complex ready work does not state why it is parallel-safe', () => {
    expect(lintPlanQuality(doc([
      item({ metadata: { difficulty: 'complex', readiness: 'ready' } }),
    ]))).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: 'item-1', rule: 'complex-ready-without-reason', severity: 'warn' }),
    ]));
  });

  it('accepts complex ready work with an explicit parallel-safe reason', () => {
    const issues = lintPlanQuality(doc([
      item({ metadata: { difficulty: 'complex', readiness: 'ready', parallelSafeReason: 'The item only touches one isolated file with its own verification.' } }),
    ]));

    expect(issues.map(issue => issue.rule)).not.toContain('complex-ready-without-reason');
  });

  it('errors when expected_outputs reuses a banned acceptance-criteria phrase', () => {
    expect(lintPlanQuality(doc([
      item({ metadata: { expected_outputs: ['passes tests'] } }),
    ]))).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: 'item-1', rule: 'expected-output-banned-phrase', severity: 'error' }),
    ]));
  });
});

describe('lintPlanQuality overlap audit', () => {
  it('warns when two edge-unconnected items have overlapping files_scope entries', () => {
    const issues = lintPlanQuality(doc([
      item({ id: 'a', metadata: { files_scope: ['src/shared.ts'] } }),
      item({ id: 'b', metadata: { files_scope: ['src/shared.ts'] } }),
    ]));

    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        itemId: null,
        rule: 'files-scope-overlap',
        severity: 'warn',
        message: expect.stringContaining('src/shared.ts'),
      }),
    ]));
    expect(qualityLintErrors(doc([
      item({ id: 'a', metadata: { files_scope: ['src/shared.ts'] } }),
      item({ id: 'b', metadata: { files_scope: ['src/shared.ts'] } }),
    ])).map(issue => issue.rule)).not.toContain('files-scope-overlap');
  });

  it('does not warn when a blocks edge orders the overlapping items', () => {
    const plan = doc([
      item({ id: 'a', metadata: { files_scope: ['src/shared.ts'] } }),
      item({ id: 'b', metadata: { files_scope: ['src/shared.ts'] } }),
    ]);
    plan.plan.edges = [{ from: 'a', to: 'b', type: 'blocks' }];

    expect(lintPlanQuality(plan).map(issue => issue.rule)).not.toContain('files-scope-overlap');
  });

  it('does not warn when the overlap is only a configured hotspot', () => {
    const plan = doc([
      item({ id: 'a', metadata: { files_scope: ['package-lock.json'] } }),
      item({ id: 'b', metadata: { files_scope: ['package-lock.json'] } }),
    ]);

    expect(lintPlanQuality(plan, { hotspots: ['package-lock.json'] }).map(issue => issue.rule)).not.toContain('files-scope-overlap');
  });
});

describe('lintPlanQuality DAG and references', () => {
  function validItem(id: string, overrides: Partial<XBriefItem> = {}): XBriefItem {
    return item({
      id,
      title: id,
      subItems: [
        ac(`${id}.ac1`, 'Given input then it returns output'),
        ac(`${id}.ac2`, 'The command rejects invalid input'),
      ],
      ...overrides,
    });
  }

  it('flags unknown edge target', () => {
    const issues = lintPlanQuality({
      ...doc([validItem('a')]),
      plan: {
        ...doc([validItem('a')]).plan,
        edges: [{ from: 'a', to: 'missing', type: 'blocks' }],
      },
    });

    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'edge-unknown-id', message: expect.stringContaining('missing') }),
    ]));
  });

  it('flags blocks cycle A->B->A', () => {
    const issues = lintPlanQuality({
      ...doc([validItem('a'), validItem('b')]),
      plan: {
        ...doc([validItem('a'), validItem('b')]).plan,
        edges: [
          { from: 'a', to: 'b', type: 'blocks' },
          { from: 'b', to: 'a', type: 'blocks' },
        ],
      },
    });

    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'edge-cycle' }),
    ]));
  });

  it('accepts acyclic DAG', () => {
    const plan = doc([validItem('a'), validItem('b'), validItem('c')]);
    plan.plan.edges = [
      { from: 'a', to: 'b', type: 'blocks' },
      { from: 'b', to: 'c', type: 'blocks' },
    ];

    expect(lintPlanQuality(plan)).toEqual([]);
  });

  it('flags foundationFor pointing nowhere', () => {
    const issues = lintPlanQuality(doc([
      validItem('a', { metadata: { requiresInspection: true, foundationFor: ['missing'] } }),
      validItem('b'),
    ]));

    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: 'a', rule: 'foundationFor-unknown-id' }),
    ]));
  });

  it('flags requiresInspection true with empty foundationFor', () => {
    const issues = lintPlanQuality(doc([
      validItem('a', { metadata: { requiresInspection: true, foundationFor: [] } }),
      validItem('b'),
    ]));

    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: 'a', rule: 'inspection-without-foundation' }),
    ]));
  });

  it('flags missing requiresInspection', () => {
    const candidate = validItem('a');
    const metadata = { ...(candidate.metadata ?? {}) };
    delete metadata.requiresInspection;
    candidate.metadata = metadata;

    const issues = lintPlanQuality(doc([
      candidate,
    ]));

    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: 'a', rule: 'inspection-missing' }),
    ]));
  });
});

describe('lintPlanQuality documentation coverage', () => {
  const noWaiver: Record<string, unknown> = {};

  function rulesForPlan(items: XBriefItem[], planMetadata = noWaiver): string[] {
    return lintPlanQuality(doc(items, planMetadata)).map(issue => issue.rule);
  }

  it('flags a plan whose items touch no documentation', () => {
    expect(lintPlanQuality(doc([item()], noWaiver))).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: null, rule: 'docs-item-missing', severity: 'error' }),
    ]));
  });

  it('accepts a dedicated docs item via metadata.kind', () => {
    expect(rulesForPlan([
      item(),
      item({ id: 'item-2', metadata: { kind: 'docs', files_scope: ['configuration/harnesses.mdx'] } }),
    ])).not.toContain('docs-item-missing');
  });

  it.each([
    ['a Mintlify page', 'configuration/harnesses.mdx'],
    ['a developer doc', 'docs/XBRIEF.md'],
    ['a rule file', '.claude/rules/prd-authoring.md'],
    ['a docs glob', 'docs/*'],
  ])('accepts a vertical slice that also updates %s', (_label, docPath) => {
    expect(rulesForPlan([
      item({ metadata: { kind: 'backend', files_scope: ['src/lib/harness.ts', docPath] } }),
    ])).not.toContain('docs-item-missing');
  });

  it('does not count a source file that merely lives beside docs', () => {
    expect(rulesForPlan([
      item({ metadata: { files_scope: ['src/lib/markdown/render.ts'] } }),
    ])).toContain('docs-item-missing');
  });

  it('ignores a cancelled docs item', () => {
    expect(rulesForPlan([
      item(),
      item({ id: 'item-2', status: 'cancelled', metadata: { kind: 'docs', files_scope: ['docs/XBRIEF.md'] } }),
    ])).toContain('docs-item-missing');
  });

  it('waives the rule when plan.metadata.docsJustification explains why', () => {
    expect(rulesForPlan([item()], { docsJustification: 'Internal refactor; no documented surface changes' }))
      .not.toContain('docs-item-missing');
  });

  it('does not accept an empty docsJustification as a waiver', () => {
    expect(rulesForPlan([item()], { docsJustification: '   ' })).toContain('docs-item-missing');
  });
});

describe('lintPlanQuality requirement traces', () => {
  it('warns on FR declared in PRD but traced by no item', () => {
    const issues = lintPlanQuality(doc([item()]), {
      prdText: [
        '## Requirements',
        '- FR-1 The command returns success',
        '- NFR-2 The command exits quickly',
      ].join('\n'),
    });

    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'trace-uncovered', severity: 'warn', message: expect.stringContaining('FR-1') }),
      expect.objectContaining({ rule: 'trace-uncovered', severity: 'warn', message: expect.stringContaining('NFR-2') }),
    ]));
  });

  it('silent when no PRD text provided', () => {
    expect(rulesFor([item()])).not.toContain('trace-uncovered');
  });

  it('silent when all FRs traced', () => {
    const issues = lintPlanQuality(doc([
      item({ metadata: { requiresInspection: false, traces: ['FR-1', 'NFR-2'] } }),
    ]), {
      prdText: [
        '## Requirements',
        '- FR-1 The command returns success',
        '- NFR-2 The command exits quickly',
      ].join('\n'),
    });

    expect(issues.map(issue => issue.rule)).not.toContain('trace-uncovered');
  });

  it.each([
    '- **FR-3** Retired 2026-12-21 (revision item 11: no enable flag).',
    '- **FR-3** — *Retired in revision 2.* It added a flag.',
    '- **FR-3 (retired in revision 4).** It added a flag.',
    '- FR-3. *(Retired here, moved to PAN-1.)*',
    '- NFR-3 _Retired_: no longer measured.',
  ])('does not warn on a retired requirement: %s', (line) => {
    const issues = lintPlanQuality(doc([item()]), {
      prdText: ['## Requirements', line].join('\n'),
    });

    expect(issues.map(issue => issue.rule)).not.toContain('trace-uncovered');
  });

  it.each([
    '- **FR-3** Lists every retired id in the report',
    '- **FR-3** Retired-hook entries are pruned at sync',
    '- **FR-3** *(Revised. The navigation clause is retired.)* The roster works with the keyboard',
  ])('still warns on a live requirement: %s', (line) => {
    const issues = lintPlanQuality(doc([item()]), {
      prdText: ['## Requirements', line].join('\n'),
    });

    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'trace-uncovered', message: expect.stringContaining('FR-3') }),
    ]));
  });

  it('warns only on the live requirement when a PRD also has a retired one', () => {
    const issues = lintPlanQuality(doc([item()]), {
      prdText: [
        '- FR-1 The command returns success',
        '- FR-2 Retired 2026-12-21: dropped',
      ].join('\n'),
    });

    const traceIssues = issues.filter(issue => issue.rule === 'trace-uncovered');
    expect(traceIssues).toHaveLength(1);
    expect(traceIssues[0].message).toContain('FR-1');
  });

  it('keeps a requirement retired when a later line repeats its ID without the marker', () => {
    const issues = lintPlanQuality(doc([item()]), {
      prdText: [
        '- **FR-2** — retired (critique round 1).',
        '- FR-2 (upper-median estimate) is gone, and its work item is removed.',
      ].join('\n'),
    });

    expect(issues.map(issue => issue.rule)).not.toContain('trace-uncovered');
  });
});

describe('lintPlanQuality observable-term tuning (PAN-1796)', () => {
  const planWith = (acTitle: string) => ({
    xBRIEFInfo: { version: '0.6', created: 'x' },
    plan: {
      id: 'pan-1', title: 't', status: 'approved',
      metadata: { docsJustification: 'Fixture plan; docs coverage is exercised in its own suite' },
      items: [{
        id: 'a', title: 'item a', status: 'pending',
        metadata: {
          requiresInspection: false,
          files_scope: ['src/a.ts'],
          files_scope_confidence: 'high',
          readiness: 'sequential',
        },
        narrative: { Action: 'Do a concrete focused thing across the named files now' },
        items: [
          { id: 'a.ac1', title: acTitle, status: 'pending', metadata: { kind: 'acceptance_criterion' } },
          { id: 'a.ac2', title: 'The command exits 0 on the happy path', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
        ],
      }],
      edges: [],
    },
  }) as any;

  it.each([
    'The alias applies at role tier when only specialist_harnesses is set',
    'resolveHarness falls back to claude-code when the binary is absent',
    'The select defaults to the built-in harness when no override is set',
    'Loading a pre-change snapshot survives without error',
    'The full precedence-matrix unit suite passes',
  ])('accepts natural engineering phrasing: %s', (title) => {
    const errors = lintPlanQuality(planWith(title)).filter((i: any) => i.severity === 'error');
    expect(errors).toEqual([]);
  });

  it('still bans "passes tests" even though "passes" is observable', () => {
    const errors = lintPlanQuality(planWith('The feature passes tests')).filter((i: any) => i.severity === 'error');
    expect(errors.some((i: any) => i.rule === 'ac-banned-phrase')).toBe(true);
  });
});

describe('lintPlanQuality projected-surface (PAN-3151)', () => {
  it('flags plan with more than 25 files and no sizeJustification', () => {
    const items = Array.from({ length: 30 }, (_, i) => item({
      id: `item-${i}`,
      metadata: {
        requiresInspection: false,
        files_scope: [`src/module-${i}/file-${i}.ts`],
        files_scope_confidence: 'high',
        readiness: 'sequential',
      },
    }));
    const issues = lintPlanQuality(doc(items));
    expect(issues.map(i => i.rule)).toContain('projected-surface');
  });

  it('passes with 1-5 files and no sizeJustification', () => {
    const items = Array.from({ length: 5 }, (_, i) => item({
      id: `item-${i}`,
      metadata: {
        requiresInspection: false,
        files_scope: [`src/file-${i}.ts`],
        files_scope_confidence: 'high',
        readiness: 'sequential',
      },
    }));
    const issues = lintPlanQuality(doc(items));
    expect(issues.map(i => i.rule)).not.toContain('projected-surface');
  });

  it('flags plan with more than 6 subsystems and no sizeJustification', () => {
    const items = Array.from({ length: 8 }, (_, i) => item({
      id: `item-${i}`,
      metadata: {
        requiresInspection: false,
        files_scope: [`src/subsys-${i}/file.ts`],
        files_scope_confidence: 'high',
        readiness: 'sequential',
      },
    }));
    const issues = lintPlanQuality(doc(items));
    expect(issues.map(i => i.rule)).toContain('projected-surface');
  });

  it('passes with 3 subsystems and no sizeJustification', () => {
    const items = Array.from({ length: 3 }, (_, i) => item({
      id: `item-${i}`,
      metadata: {
        requiresInspection: false,
        files_scope: [`src/subsys-${i}/file.ts`],
        files_scope_confidence: 'high',
        readiness: 'sequential',
      },
    }));
    const issues = lintPlanQuality(doc(items));
    expect(issues.map(i => i.rule)).not.toContain('projected-surface');
  });

  it('suppresses projected-surface error with sizeJustification', () => {
    const items = Array.from({ length: 30 }, (_, i) => item({
      id: `item-${i}`,
      metadata: {
        requiresInspection: false,
        files_scope: [`src/file-${i}.ts`],
        files_scope_confidence: 'high',
        readiness: 'sequential',
      },
    }));
    const issues = lintPlanQuality(doc(items, { sizeJustification: 'This is genuinely inseparable work.' }));
    expect(issues.map(i => i.rule)).not.toContain('projected-surface');
  });

  it('excludes cancelled items from file and subsystem counts', () => {
    const items = [
      ...Array.from({ length: 26 }, (_, i) => item({
        id: `item-${i}`,
        metadata: {
          requiresInspection: false,
          files_scope: [`src/file-${i}.ts`],
          files_scope_confidence: 'high',
          readiness: 'sequential',
        },
      })),
      item({
        id: 'cancelled-item',
        status: 'cancelled',
        metadata: {
          requiresInspection: false,
          files_scope: ['src/excluded/file.ts'],
          files_scope_confidence: 'high',
          readiness: 'sequential',
        },
      }),
    ];
    const issues = lintPlanQuality(doc(items));
    // 26 files (not counting the cancelled one), so should error
    expect(issues.map(i => i.rule)).toContain('projected-surface');
  });

  it('counts all root-level files as one subsystem, so 8 root files plus one package pass (PAN-6955)', () => {
    const issues = lintPlanQuality(doc([item({
      metadata: {
        requiresInspection: false,
        files_scope: ['Makefile', 'README', 'LICENSE', 'VERSION', 'CHANGELOG', 'go.mod', 'package.json', 'tsconfig.json', 'src/lib/a.ts'],
        files_scope_confidence: 'high',
        readiness: 'sequential',
      },
    })]));
    expect(issues.map(i => i.rule)).not.toContain('projected-surface');
  });

  it('fails at 7 subsystems when root files are counted alongside 6 others, and the message says 7 (PAN-6955)', () => {
    const issues = lintPlanQuality(doc([item({
      metadata: {
        requiresInspection: false,
        files_scope: ['Makefile', 'a/file.ts', 'b/file.ts', 'c/file.ts', 'd/file.ts', 'e/file.ts', 'f/file.ts'],
        files_scope_confidence: 'high',
        readiness: 'sequential',
      },
    })]));
    const projectedSurface = issues.find(i => i.rule === 'projected-surface');
    expect(projectedSurface?.message).toContain('7 subsystems');
  });

  it('still fails on 7 glob directory entries (PAN-6955)', () => {
    const issues = lintPlanQuality(doc([item({
      metadata: {
        requiresInspection: false,
        files_scope: Array.from({ length: 7 }, (_, i) => `dir-${i}/*`),
        files_scope_confidence: 'high',
        readiness: 'sequential',
      },
    })]));
    expect(issues.map(i => i.rule)).toContain('projected-surface');
  });

  it('counts Makefile and ./Makefile as one file (PAN-6955)', () => {
    const issues = lintPlanQuality(doc([
      item({ id: 'item-0', metadata: {
        requiresInspection: false,
        // Three segments so every entry shares the 'src/pkg' subsystem (first two segments).
        files_scope: Array.from({ length: 24 }, (_, i) => `src/pkg/file-${i}.ts`),
        files_scope_confidence: 'high',
        readiness: 'sequential',
      } }),
      item({ id: 'item-1', metadata: {
        requiresInspection: false,
        files_scope: ['Makefile', './Makefile'],
        files_scope_confidence: 'high',
        readiness: 'sequential',
      } }),
    ]));
    // 24 + 1 deduplicated file = 25, at the limit but not over it.
    expect(issues.map(i => i.rule)).not.toContain('projected-surface');
  });
});

describe('lintPlanQuality ownership and interfaces (PAN-7864)', () => {
  const sharing = (id: string, expects: string) =>
    item({ id, metadata: { interfaces: [{ name: 'webhook job key', expects }] } });
  const integrationChecks = [{ interface: 'webhook job key', owner: 'queue', check: 'Two deliveries of the same event start one job' }];
  const lint = (handler: string) => lintPlanQuality(
    doc([sharing('handler', handler), sharing('queue', 'event ID')], { docsJustification: 'Fixture plan', integrationChecks }),
  );

  it('makes a conflict between two items an error of the plan', () => {
    expect(lint('delivery ID')).toEqual([{
      itemId: null,
      rule: 'interface-conflict',
      severity: 'error',
      message: expect.stringContaining('handler expects "delivery ID", queue expects "event ID"'),
    }]);
    expect(lint('event ID')).toEqual([]);
  });

  it('gives an issue about one item to that item', () => {
    expect(lintPlanQuality(doc([item({ metadata: { excludes: ['start one job per event'] } })])))
      .toMatchObject([{ itemId: 'item-1', rule: 'owner-missing', severity: 'error' }]);
  });
});

describe('numbered item ids (PAN-8090)', () => {
  const rules = (document: XBriefDocument, numberedItemIds?: boolean) =>
    qualityLintErrors(document, { numberedItemIds }).filter(({ rule }) => rule === 'item-id-not-numbered').map(({ itemId }) => itemId);

  it('accepts wi-<number> and rejects every other id when the project keeps its tickets apart', () => {
    expect(rules(doc([item({ id: 'wi-1' }), item({ id: 'wi-20' })]), true)).toEqual([]);
    expect(rules(doc([item({ id: 'wi-1' }), item({ id: 'fix-the-login' }), item({ id: 'wi-x' }), item({ id: 'wi-1-login' })]), true)).toEqual(['fix-the-login', 'wi-x', 'wi-1-login']);
  });

  it('rejects a criterion with words in its id, which is a commit trailer too', () => {
    expect(rules(doc([item({ id: 'wi-1', subItems: [ac('wi-1.login-fails', 'Given a wrong password then it fails'), ac('wi-1.ac2', 'Given a user then it returns success')] })]), true)).toEqual(['wi-1']);
  });

  it('accepts both kinds of id in every other project', () => {
    expect(rules(doc([item({ id: 'wi-1' }), item({ id: 'fix-the-login' })]))).toEqual([]);
  });
});
