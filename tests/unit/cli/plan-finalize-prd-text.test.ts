/**
 * PAN-6315: readPrdDraftText must accept both the canonical lowercase PRD
 * filename and the legacy uppercase one, and the trace-coverage lint must
 * see FR ids declared in either.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { readPrdDraftText } from '../../../src/cli/commands/plan-finalize.js';
import { evaluatePlanFinalizeQualityGate } from '../../../src/cli/commands/plan-finalize.js';
import type { XBriefDocument } from '../../../src/lib/xbrief/types.js';

const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'plan-finalize-prd-text-'));
  tmpDirs.push(root);
  await mkdir(join(root, '.pan', 'drafts'), { recursive: true });
  return root;
}

function makeDoc(): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-06-12T00:00:00Z' },
    plan: {
      id: 'PAN-9',
      title: 'Plan',
      status: 'proposed',
      metadata: { docsJustification: 'Fixture plan; docs coverage is exercised in its own suite' },
      items: [
        {
          id: 'item-1',
          title: 'Implement behavior',
          status: 'pending',
          narrative: { Action: 'Implement the behavior with explicit files and verification steps' },
          metadata: {
            kind: 'backend',
            requiresInspection: false,
            files_scope: ['src/item-1.ts'],
            files_scope_confidence: 'high',
            readiness: 'sequential',
          },
          subItems: [],
        },
      ],
      edges: [],
    },
  };
}

describe('readPrdDraftText (PAN-6315)', () => {
  it('reads a lowercase PRD draft', async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, '.pan', 'drafts', 'pan-9.md'), '- FR-1 thing', 'utf8');

    expect(readPrdDraftText(ws, 'PAN-9')).toBe('- FR-1 thing');
  });

  it('reads an uppercase PRD draft', async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, '.pan', 'drafts', 'PAN-9.md'), '- FR-1 thing', 'utf8');

    expect(readPrdDraftText(ws, 'PAN-9')).toBe('- FR-1 thing');
  });

  it('returns undefined when neither case exists', async () => {
    const ws = await makeWorkspace();

    expect(readPrdDraftText(ws, 'PAN-9')).toBeUndefined();
  });

  it('a lowercase PRD declaring FR-1 surfaces an uncovered-trace warning when no item traces it', async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, '.pan', 'drafts', 'pan-9.md'), '- FR-1 thing', 'utf8');

    const prdText = readPrdDraftText(ws, 'PAN-9');
    const result = evaluatePlanFinalizeQualityGate(makeDoc(), { prdText });

    expect(result.issues.some(i => i.rule === 'trace-uncovered')).toBe(true);
  });

  it('rejects a worded item id of a private ticket, also with --no-quality-lint (PAN-8090)', () => {
    for (const qualityLint of [true, false]) {
      const result = evaluatePlanFinalizeQualityGate(makeDoc(), { qualityLint, numberedItemIds: true });
      expect(result.ok).toBe(false);
      expect(result.issues.some(i => i.rule === 'item-id-not-numbered')).toBe(true);
    }
    expect(evaluatePlanFinalizeQualityGate(makeDoc(), { qualityLint: false }).ok).toBe(true);
  });
});
