/**
 * The names of every field Overdeck writes to a plan file (PAN-6949).
 *
 * `satisfies` makes a new field in types.ts a type error here until it is
 * listed. tests/unit/xbrief/coverage.test.ts then fails until the plan viewer
 * has a section and a control for it.
 */
import type { XBriefInfo, XBriefItem, XBriefItemMetadata, XBriefPlan } from './types.js';

/** The declared names of T, without its index signature. */
type Declared<T> = keyof { [K in keyof T as string extends K ? never : K]-?: true };
type Names<T> = Record<Declared<T>, true>;

export const PERSISTED_XBRIEF_FIELDS = {
  xBRIEFInfo: Object.keys({
    version: true, created: true, updated: true, author: true, description: true, inspectionPolicy: true,
  } satisfies Names<XBriefInfo>),
  plan: Object.keys({
    id: true, title: true, status: true, author: true, uid: true, sequence: true, references: true, created: true,
    updated: true, tags: true, autoDecisions: true, narratives: true, metadata: true, memberProjects: true, items: true,
    edges: true,
  } satisfies Names<XBriefPlan>),
  planMetadata: Object.keys({
    canonicalFilename: true, promotionIntent: true, docsJustification: true, expectedBehaviors: true,
    integrationChecks: true,
  } satisfies Names<NonNullable<XBriefPlan['metadata']>>),
  item: Object.keys({
    id: true, title: true, status: true, priority: true, created: true, completed: true, startDate: true, endDate: true,
    dueDate: true, metadata: true, repo: true, releasePrereqs: true, narrative: true, items: true, subItems: true,
  } satisfies Names<XBriefItem>),
  itemMetadata: Object.keys({
    difficulty: true, kind: true, issueLabel: true, phase: true, files_scope: true, files_scope_confidence: true,
    verify_commands: true, expected_outputs: true, readiness: true, requiresSynthesis: true, owns: true, excludes: true, reviews: true,
    interfaces: true,
  } satisfies Names<XBriefItemMetadata>),
};
