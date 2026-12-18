/**
 * PAN-6512: complete-planning validates scenario references and promotes the pinned plan.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
}));

vi.mock('../../xbrief/factory-cases-load.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../xbrief/factory-cases-load.js')>();
  return { ...actual, checkPlanScenarios: vi.fn(actual.checkPlanScenarios) };
});

vi.mock('../../pan-dir/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../pan-dir/index.js')>();
  return { ...actual, writeSpecForIssue: vi.fn(actual.writeSpecForIssue) };
});

import { completePlanningArtifacts } from '../planning-promotion.js';
import { checkPlanScenarios } from '../../xbrief/factory-cases-load.js';
import { writeSpecForIssue } from '../../pan-dir/index.js';
import { PlanQualityLintError, type QualityIssue } from '../../xbrief/quality-lint.js';
import type { XBriefDocument } from '../../xbrief/types.js';

const ISSUE_ID = 'PAN-6512';
const DIGEST = `sha256:${'e'.repeat(64)}`;
let root: string;

function makeDoc(scenario?: string): XBriefDocument {
  const acMetadata = (extra: Record<string, unknown> = {}) => ({ kind: 'acceptance_criterion', ...extra });
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-05-16T00:00:00.000Z' },
    plan: {
      id: ISSUE_ID,
      title: 'Scenario promotion',
      status: 'draft',
      metadata: { docsJustification: 'Promotion-mechanics fixture; documentation coverage is exercised in the quality-lint suite' },
      items: [{
        id: 'item-1',
        title: 'Promote spec',
        status: 'pending',
        narrative: { Action: 'Promote the finalized spec into the project planning directory' },
        metadata: { requiresInspection: false, files_scope: ['.pan/spec.vbrief.json'], files_scope_confidence: 'high', readiness: 'ready' },
        subItems: [
          { id: 'item-1.ac1', title: 'The project spec directory stores the promoted xBRIEF', status: 'pending', metadata: acMetadata(scenario ? { scenario } : {}) },
          { id: 'item-1.ac2', title: 'The promoted xBRIEF persists proposed status', status: 'pending', metadata: acMetadata() },
        ],
      }],
      edges: [],
    },
  };
}

function makeWorkspace(doc: XBriefDocument): { projectPath: string; workspacePath: string } {
  const workspacePath = join(root, 'workspaces', `feature-${ISSUE_ID.toLowerCase()}`);
  mkdirSync(join(workspacePath, '.pan'), { recursive: true });
  writeFileSync(join(workspacePath, '.pan', 'spec.vbrief.json'), JSON.stringify(doc, null, 2));
  return { projectPath: root, workspacePath };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'planning-promotion-scenarios-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.mocked(checkPlanScenarios).mockClear();
  vi.mocked(writeSpecForIssue).mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('completePlanningArtifacts scenario check (PAN-6512)', () => {
  it('rejects with PlanQualityLintError carrying the scenario issues and writes no spec', async () => {
    const issues: QualityIssue[] = [{ itemId: 'item-1', rule: 'scenario-unknown', message: 'AC "item-1.ac1" scenario "checkout.absent": not found.', severity: 'error' }];
    vi.mocked(checkPlanScenarios).mockImplementationOnce(async (_workspace, doc) => ({ issues, doc, pins: new Map(), manifest: null }));
    const { projectPath, workspacePath } = makeWorkspace(makeDoc('checkout.absent'));

    const failure = await completePlanningArtifacts({ projectPath, workspacePath, issueId: ISSUE_ID }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PlanQualityLintError);
    expect((failure as PlanQualityLintError).issues).toEqual(issues);
    expect(writeSpecForIssue).toHaveBeenCalledTimes(0);
    expect(readdirSync(join(workspacePath, '.pan'))).not.toContain('specs');
  });

  it('promotes the pinned document the scenario check returns', async () => {
    vi.mocked(checkPlanScenarios).mockImplementationOnce(async (_workspace, doc) => {
      const pinned = structuredClone(doc);
      pinned.plan.items[0]!.subItems![0]!.metadata!.scenarioDigest = DIGEST;
      return { issues: [], doc: pinned, pins: new Map([['item-1\u0000item-1.ac1', DIGEST]]), manifest: null };
    });
    const { projectPath, workspacePath } = makeWorkspace(makeDoc('checkout.guest-pays'));

    await completePlanningArtifacts({ projectPath, workspacePath, issueId: ISSUE_ID });

    expect(writeSpecForIssue).toHaveBeenCalledTimes(1);
    const written = vi.mocked(writeSpecForIssue).mock.calls[0]![1] as XBriefDocument;
    expect(written.plan.items[0]!.subItems![0]!.metadata).toEqual({ kind: 'acceptance_criterion', scenario: 'checkout.guest-pays', scenarioDigest: DIGEST });
    // CodeRabbit 4907288735: the pins also land in the workspace draft, so a later completion compares against them.
    const draft = JSON.parse(readFileSync(join(workspacePath, '.pan', 'spec.vbrief.json'), 'utf8')) as XBriefDocument;
    expect(draft.plan.items[0]!.subItems![0]!.metadata?.scenarioDigest).toBe(DIGEST);
  });

  it('promotes a plan without references as the unchanged workspace document', async () => {
    const doc = makeDoc();
    const { projectPath, workspacePath } = makeWorkspace(doc);

    await completePlanningArtifacts({ projectPath, workspacePath, issueId: ISSUE_ID });

    expect(checkPlanScenarios).toHaveBeenCalledTimes(1);
    const checked = await vi.mocked(checkPlanScenarios).mock.results[0]!.value;
    expect(checked.manifest).toBeNull();
    const written = vi.mocked(writeSpecForIssue).mock.calls[0]![1];
    expect(written).toBe(vi.mocked(checkPlanScenarios).mock.calls[0]![1]);
    expect(written).toEqual(doc);
    expect(readFileSync(join(workspacePath, '.pan', 'spec.vbrief.json'), 'utf8')).toBe(JSON.stringify(doc, null, 2));
  });
});
