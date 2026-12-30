import {
  COMMITLESS_ITEM_KINDS,
  subItemsOf,
  type FilesScopeConfidence,
  type ItemReadiness,
  type XBriefDifficulty,
  type XBriefDocument,
  type XBriefItem,
  type XBriefItemMetadata,
  type XBriefSubItem,
} from './types.js';
import { lintExpectedBehaviors } from './expected-behaviors.js';
import { checkOwnership } from '../../../packages/xbrief/ownership.mjs';
import { analyzeSwarmReadiness } from './swarm-readiness.js';

export interface QualityIssue {
  itemId: string | null;
  rule: string;
  message: string;
  severity: 'error' | 'warn';
}

export class PlanQualityLintError extends Error {
  constructor(public readonly issues: QualityIssue[]) {
    super(`xBRIEF quality lint failed with ${issues.length} issue${issues.length === 1 ? '' : 's'}`);
    this.name = 'PlanQualityLintError';
  }
}

/**
 * PAN-6944: what the host record says about the issue's member projects, built by
 * `resolvePlanMembershipContext` (plan-membership.ts). The lint never reads the host itself.
 */
export interface PlanMembershipContext {
  /** Ready member keys, home first in record order; null when the issue does not span projects. */
  readyKeys: string[] | null;
  /** The home project key, when known. */
  home: string | null;
  /** How many members the host record lists; null when there is no record. */
  recordedMembers: number | null;
}

/** PAN-6955: what an extensionless files_scope entry is on disk. */
export type ScopePathKind = 'file' | 'directory';

/** Looks up an entry in the item's repo (`item.repo`, absent = home); undefined when missing or unchecked. */
export type ScopeKindLookup = (scope: string, repo?: string) => ScopePathKind | undefined;

export interface QualityLintOptions {
  prdText?: string;
  hotspots?: string[];
  /** The plan's own issue id; defaults to `plan.id`. */
  issueId?: string;
  /** PAN-6944: host membership. Without it a plan naming members, repos or release waits fails. */
  members?: PlanMembershipContext;
  /** PAN-6955: built by `resolveScopeKinds` (files-scope-kinds.ts). Without it only known names pass. */
  scopeKind?: ScopeKindLookup;
  /** PAN-8090: the item ids reach the commits of a repository that must not name the ticket's content. */
  numberedItemIds?: boolean;
}

// These lists are summarized in src/lib/cloister/prompts/planning.md (WI-14) — update both together.
export const PLACEHOLDER_AC_PATTERNS = ['acceptance criteria for', 'copy from parent', 'copy from specification', 'placeholder', 'refine from parent', 'tbd', 'to be defined', 'to refine', 'todo'];
export const DOCS_ONLY_AC_PATTERNS = ['docs updated', 'documentation updated', 'readme updated', 'update docs', 'update documentation', 'update readme'];
export const VAGUE_AC_PATTERNS = ['displays a message', 'handles errors', 'is implemented', 'is updated', 'passes tests', 'shows a message', 'updates the ui', 'works as expected', 'make it work', 'implement the feature', 'change the code', 'update the code'];
export const OBSERVABLE_TERMS = ['blocks', 'creates', 'deletes', 'displays', 'emits', 'fails', 'persists', 'records', 'redirects', 'rejects', 'renders', 'returns', 'saves', 'shows', 'stores', 'updates', 'validates', 'exits', 'prints', 'logs', 'throws', 'spawns', 'opens', 'closes', 'sends', 'receives', 'resolves', 'refuses', 'marks', 'syncs', 'commits', 'pushes', 'accepts', 'applies', 'collapses', 'contains', 'covers', 'defaults to', 'falls back', 'preserves', 'produces', 'passes', 'respects', 'routes', 'survives', 'wins', 'when ', 'given ', 'then '];

export const PROJECTED_SURFACE_MAX_FILES = 25;
export const PROJECTED_SURFACE_MAX_SUBSYSTEMS = 6;

/** PAN-6955: basenames that are files by convention although they have no extension. */
export const KNOWN_EXTENSIONLESS_FILES: ReadonlySet<string> = new Set([
  'AUTHORS', 'BUILD', 'Brewfile', 'CHANGELOG', 'CODEOWNERS', 'CONTRIBUTORS', 'COPYING', 'Caddyfile',
  'Containerfile', 'Dockerfile', 'Fastfile', 'GNUmakefile', 'Gemfile', 'Jenkinsfile', 'Justfile',
  'LICENCE', 'LICENSE', 'MAINTAINERS', 'Makefile', 'NOTICE', 'Pipfile', 'Podfile', 'Procfile',
  'README', 'Rakefile', 'VERSION', 'Vagrantfile', 'WORKSPACE', 'gradlew', 'justfile', 'makefile', 'mvnw',
]);

const BANNED_AC_PATTERNS = [
  ...PLACEHOLDER_AC_PATTERNS,
  ...DOCS_ONLY_AC_PATTERNS,
  ...VAGUE_AC_PATTERNS,
];

const FILES_SCOPE_CONFIDENCE_VALUES = new Set<FilesScopeConfidence>(['high', 'medium', 'low']);
const ITEM_READINESS_VALUES = new Set<ItemReadiness>(['ready', 'sequential', 'needs_refinement']);
const HEAVY_DIFFICULTIES = new Set<XBriefDifficulty>(['complex', 'expert']);
const PARALLEL_SAFE_REASON_FIELDS = ['parallelSafeReason', 'parallel_safe_reason', 'readinessReason', 'readiness_reason'];

function issue(itemId: string | null, rule: string, message: string): QualityIssue {
  return { itemId, rule, message, severity: 'error' };
}

function warning(itemId: string | null, rule: string, message: string): QualityIssue {
  return { itemId, rule, message, severity: 'warn' };
}

function acceptanceCriteria(item: XBriefItem): XBriefSubItem[] {
  return subItemsOf(item).filter(subItem => subItem.metadata?.kind === 'acceptance_criterion');
}

function hasAcJustification(item: XBriefItem): boolean {
  const value = item.metadata?.acJustification;
  return typeof value === 'string' && value.trim().length > 0;
}

function wordCount(value: string): number {
  return value.trim().split(/\s+/).filter(Boolean).length;
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

function hasParallelSafeReason(metadata: XBriefItemMetadata): boolean {
  return PARALLEL_SAFE_REASON_FIELDS.some(field => (stringValue(metadata[field])?.length ?? 0) > 0);
}

function hasFilenameLikeSegment(value: string): boolean {
  const segment = value.split('/').filter(Boolean).at(-1) ?? value;
  return segment.includes('.');
}

function isDocumentationPath(value: string): boolean {
  const scope = value.trim().toLowerCase();
  if (!scope) return false;
  if (/\.mdx?$/.test(scope)) return true;
  return scope.split('/').filter(Boolean).some(segment => segment === 'docs');
}

function documentsSomething(item: XBriefItem): boolean {
  if (item.metadata?.kind === 'docs') return true;
  const filesScope = item.metadata?.files_scope;
  if (!Array.isArray(filesScope)) return false;
  return filesScope.some(scope => typeof scope === 'string' && isDocumentationPath(scope));
}

const BROAD_SCOPE = 'is too broad; use concrete files or narrow globs';

/** Why a files_scope entry is too broad, or null when it is acceptable (precedence: PAN-6955 D1). */
function broadFilesScopeReason(value: string, kind: ScopePathKind | undefined): string | null {
  const scope = value.trim();
  if (!scope || scope.includes('**') || scope.endsWith('/')) return BROAD_SCOPE;
  if (scope.includes('*')) return scope.includes('/') ? null : BROAD_SCOPE;
  if (hasFilenameLikeSegment(scope)) return null;
  if (kind === 'directory') return BROAD_SCOPE;
  if (kind === 'file' || KNOWN_EXTENSIONLESS_FILES.has(scope.split('/').at(-1)!)) return null;
  const glob = scope.includes('/') ? `${scope}*` : `./${scope}*`;
  return `is too broad: it has no extension and could not be confirmed as a file. Name an existing file, or write "${glob}" if this item creates the file`;
}

function lintRequiredDispatchMetadata(item: XBriefItem, scopeKind?: ScopeKindLookup): QualityIssue[] {
  const issues: QualityIssue[] = [];
  const metadata = item.metadata ?? {};
  const filesScope = metadata.files_scope;

  // PAN-7128: a commitless item (research, decision) may touch no file, so `[]` is allowed for it.
  const emptyAllowed = Array.isArray(filesScope) && filesScope.length === 0
    && (COMMITLESS_ITEM_KINDS as readonly string[]).includes(metadata.kind ?? '');
  if (!emptyAllowed && (!Array.isArray(filesScope) || filesScope.length === 0)) {
    issues.push(issue(item.id, 'files-scope-missing', `Item ${item.id} metadata.files_scope is required and must name at least one concrete file or narrow glob`));
  } else {
    for (const scope of filesScope) {
      if (typeof scope !== 'string' || scope.trim().length === 0) {
        issues.push(issue(item.id, 'files-scope-invalid', `Item ${item.id} metadata.files_scope contains an empty or non-string entry`));
      } else {
        const reason = broadFilesScopeReason(scope, scopeKind?.(scope, item.repo));
        if (reason) {
          issues.push(issue(item.id, 'files-scope-broad', `Item ${item.id} metadata.files_scope entry "${scope}" ${reason}`));
        }
      }
    }
  }

  if (!FILES_SCOPE_CONFIDENCE_VALUES.has(metadata.files_scope_confidence as FilesScopeConfidence)) {
    issues.push(issue(item.id, 'files-scope-confidence-missing', `Item ${item.id} metadata.files_scope_confidence is required and must be high, medium, or low`));
  }

  if (!ITEM_READINESS_VALUES.has(metadata.readiness as ItemReadiness)) {
    issues.push(issue(item.id, 'readiness-missing', `Item ${item.id} metadata.readiness is required and must be ready, sequential, or needs_refinement`));
  }

  if (metadata.readiness === 'ready' && metadata.files_scope_confidence === 'low') {
    issues.push(issue(item.id, 'ready-low-confidence', `Item ${item.id} cannot be readiness:ready with files_scope_confidence:low`));
  }

  if (metadata.readiness === 'ready' && metadata.difficulty && HEAVY_DIFFICULTIES.has(metadata.difficulty) && !hasParallelSafeReason(metadata)) {
    issues.push(warning(item.id, 'complex-ready-without-reason', `Item ${item.id} is ${metadata.difficulty} and readiness:ready but does not state why it is parallel-safe`));
  }

  const expectedOutputs = metadata.expected_outputs;
  if (Array.isArray(expectedOutputs)) {
    for (const [index, output] of expectedOutputs.entries()) {
      if (typeof output !== 'string') continue;
      const banned = BANNED_AC_PATTERNS.find(pattern => output.toLowerCase().includes(pattern));
      if (banned) {
        issues.push(issue(item.id, 'expected-output-banned-phrase', `Item ${item.id} metadata.expected_outputs[${index}] contains banned phrase "${banned}"`));
      }
    }
  }

  return issues;
}

function lintItem(item: XBriefItem, scopeKind?: ScopeKindLookup): QualityIssue[] {
  const issues: QualityIssue[] = [];
  const acs = acceptanceCriteria(item);

  if (acs.length === 0) {
    issues.push(issue(item.id, 'ac-missing', `Item ${item.id} has no acceptance criteria`));
  } else if (!hasAcJustification(item) && (acs.length < 2 || acs.length > 5)) {
    issues.push(issue(item.id, 'ac-count', `Item ${item.id} has ${acs.length} acceptance criterion; expected 2-5 or metadata.acJustification`));
  }

  for (const ac of acs) {
    const title = ac.title.toLowerCase();
    const banned = BANNED_AC_PATTERNS.find(pattern => title.includes(pattern));
    if (banned) {
      issues.push(issue(item.id, 'ac-banned-phrase', `Acceptance criterion ${ac.id} contains banned phrase "${banned}"`));
    }
    if (!OBSERVABLE_TERMS.some(term => title.includes(term))) {
      issues.push(issue(item.id, 'ac-not-observable', `Acceptance criterion ${ac.id} does not name observable behavior`));
    }
  }

  const action = item.narrative?.Action?.trim() ?? '';
  if (!action || wordCount(action) < 8) {
    issues.push(issue(item.id, 'action-too-thin', `Item ${item.id} narrative.Action must contain at least 8 words`));
  }

  if (!Object.prototype.hasOwnProperty.call(item.metadata ?? {}, 'requiresInspection')) {
    issues.push(issue(item.id, 'inspection-missing', `Item ${item.id} metadata.requiresInspection is required`));
  }

  const foundationFor = item.metadata?.foundationFor;
  if (item.metadata?.requiresInspection === true && (!Array.isArray(foundationFor) || foundationFor.length === 0)) {
    issues.push(issue(item.id, 'inspection-without-foundation', `Item ${item.id} requires inspection but has no metadata.foundationFor entries`));
  }

  issues.push(...lintRequiredDispatchMetadata(item, scopeKind));

  return issues;
}

function lintDocumentReferences(doc: XBriefDocument): QualityIssue[] {
  const issues: QualityIssue[] = [];
  const itemIds = new Set(doc.plan.items.map(item => item.id));

  for (const edge of doc.plan.edges ?? []) {
    if (!itemIds.has(edge.from)) {
      issues.push(issue(null, 'edge-unknown-id', `Edge references unknown from item "${edge.from}"`));
    }
    if (!itemIds.has(edge.to)) {
      issues.push(issue(null, 'edge-unknown-id', `Edge references unknown to item "${edge.to}"`));
    }
  }

  for (const item of doc.plan.items) {
    const foundationFor = item.metadata?.foundationFor;
    if (!Array.isArray(foundationFor)) continue;
    for (const target of foundationFor) {
      if (typeof target !== 'string' || !itemIds.has(target)) {
        issues.push(issue(item.id, 'foundationFor-unknown-id', `Item ${item.id} metadata.foundationFor references unknown item "${String(target)}"`));
      }
    }
  }

  if (hasBlocksCycle(doc)) {
    issues.push(issue(null, 'edge-cycle', 'Plan contains a cycle in blocks edges'));
  }

  return issues;
}

/**
 * PAN-7001: the retirement marker named in sync-sources/rules/prd-authoring.md.
 * "Retired" must be the first word after the requirement ID, whatever the markup.
 */
const RETIRED_MARKER = /^[^\p{L}\p{N}]*retired(?![\p{L}\p{N}-])/iu;

/** Requirement IDs the PRD declares and has not retired. One marked line retires the ID. */
function collectLiveTraceIds(prdText: string): Set<string> {
  const live = new Set<string>();
  const retired = new Set<string>();
  for (const [, id, text] of prdText.matchAll(/^[-*\s]*\b((?:FR|NFR)-\d+)\b(.*)$/gm)) {
    live.add(id);
    if (RETIRED_MARKER.test(text)) retired.add(id);
  }
  for (const id of retired) live.delete(id);
  return live;
}

function collectCoveredTraceIds(doc: XBriefDocument): Set<string> {
  const ids = new Set<string>();
  for (const item of doc.plan.items) {
    if (item.status === 'cancelled') continue;
    const traces = item.metadata?.traces;
    if (!Array.isArray(traces)) continue;
    for (const trace of traces) {
      if (typeof trace === 'string') ids.add(trace);
    }
  }
  return ids;
}

function lintTraceCoverage(doc: XBriefDocument, prdText?: string): QualityIssue[] {
  if (!prdText) return [];
  const declared = collectLiveTraceIds(prdText);
  if (declared.size === 0) return [];
  const covered = collectCoveredTraceIds(doc);
  return Array.from(declared)
    .filter(id => !covered.has(id))
    .map(id => warning(null, 'trace-uncovered', `Requirement ${id} is declared in the PRD but no plan item metadata.traces references it`));
}

function lintDocsCoverage(doc: XBriefDocument): QualityIssue[] {
  if (stringValue(doc.plan.metadata?.docsJustification)) return [];

  const active = doc.plan.items.filter(item => item.status !== 'cancelled');
  if (active.some(documentsSomething)) return [];

  return [issue(
    null,
    'docs-item-missing',
    'Plan has no documentation work item: no active item sets metadata.kind "docs" or names a documentation file (.md/.mdx, or a docs/ path) in metadata.files_scope. Add the item naming the exact doc files it touches, or set plan.metadata.docsJustification to state why the change alters no documented surface.',
  )];
}

function orderedPairKey(left: string, right: string): string {
  return [left, right].sort().join('\0');
}

function connectedBlocksPairs(doc: XBriefDocument): Set<string> {
  const itemIds = new Set(doc.plan.items.map(item => item.id));
  const pairs = new Set<string>();
  for (const edge of doc.plan.edges ?? []) {
    if (edge.type !== 'blocks' || !itemIds.has(edge.from) || !itemIds.has(edge.to)) continue;
    pairs.add(orderedPairKey(edge.from, edge.to));
  }
  return pairs;
}

function lintOverlapAudit(doc: XBriefDocument, options: Pick<QualityLintOptions, 'hotspots'> = {}): QualityIssue[] {
  const issues: QualityIssue[] = [];
  const activeItemIds = new Set(doc.plan.items.filter(item => item.status !== 'cancelled').map(item => item.id));
  const connectedPairs = connectedBlocksPairs(doc);
  const seenPairs = new Set<string>();
  const verdict = analyzeSwarmReadiness(doc, { hotspots: options.hotspots });

  for (const group of verdict.conflictGroups) {
    if (group.itemIds.length !== 2 || group.sharedFiles.length === 0) continue;
    const [left, right] = group.itemIds;
    if (!left || !right || !activeItemIds.has(left) || !activeItemIds.has(right)) continue;

    const pairKey = orderedPairKey(left, right);
    if (connectedPairs.has(pairKey) || seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);

    issues.push(warning(
      null,
      'files-scope-overlap',
      `Items ${left} and ${right} have overlapping metadata.files_scope entries: ${group.sharedFiles.join(', ')}. Add a blocks edge, merge the items, or accept serialization.`,
    ));
  }

  return issues;
}

function hasBlocksCycle(doc: XBriefDocument): boolean {
  const itemIds = new Set(doc.plan.items.map(item => item.id));
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();

  for (const id of itemIds) {
    inDegree.set(id, 0);
    outgoing.set(id, []);
  }

  for (const edge of doc.plan.edges ?? []) {
    if (edge.type !== 'blocks' || !itemIds.has(edge.from) || !itemIds.has(edge.to)) continue;
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
    outgoing.get(edge.from)?.push(edge.to);
  }

  const queue = Array.from(itemIds).filter(id => (inDegree.get(id) ?? 0) === 0);
  let visited = 0;
  for (let index = 0; index < queue.length; index++) {
    const current = queue[index]!;
    visited++;
    for (const next of outgoing.get(current) ?? []) {
      const nextDegree = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDegree);
      if (nextDegree === 0) queue.push(next);
    }
  }

  return visited < itemIds.size;
}

function lintProjectedSurface(doc: XBriefDocument): QualityIssue[] {
  const issues: QualityIssue[] = [];

  // Collect all files_scope entries from non-cancelled items
  const files = new Set<string>();
  const subsystems = new Set<string>();

  for (const item of doc.plan.items) {
    if (item.status === 'cancelled') continue;

    const filesScope = item.metadata?.files_scope;
    if (Array.isArray(filesScope)) {
      for (const scope of filesScope) {
        const path = scope.replace(/^(?:\.\/)+/, '');
        // Strip wildcard tails from globs (e.g., 'src/**/*' → 'src')
        const normalized = path.replace(/\/\*+$/, '');
        files.add(normalized);

        // PAN-6955: all root-level files together are one subsystem
        if (!path.includes('/')) {
          subsystems.add('(root)');
          continue;
        }

        // Extract subsystem (first two path segments)
        const parts = normalized.split('/');
        if (parts.length >= 2) {
          subsystems.add(`${parts[0]}/${parts[1]}`);
        } else if (parts.length === 1) {
          subsystems.add(parts[0]!);
        }
      }
    }
  }

  const fileCount = files.size;
  const subsystemCount = subsystems.size;
  const hasJustification = typeof doc.plan.metadata?.sizeJustification === 'string' && doc.plan.metadata.sizeJustification.trim().length > 0;

  if ((fileCount > PROJECTED_SURFACE_MAX_FILES || subsystemCount > PROJECTED_SURFACE_MAX_SUBSYSTEMS) && !hasJustification) {
    issues.push(
      issue(
        null,
        'projected-surface',
        `Plan touches ${fileCount} files (limit: ${PROJECTED_SURFACE_MAX_FILES}) and ${subsystemCount} subsystems (limit: ${PROJECTED_SURFACE_MAX_SUBSYSTEMS}). Split into independently-shippable sibling issues per the swarm contract, or set plan.metadata.sizeJustification for genuinely inseparable work.`,
      ),
    );
  }

  return issues;
}

function keyList(keys: readonly string[]): string {
  return keys.length > 0 ? keys.join(', ') : '(none)';
}

/**
 * PAN-6944: member keys and release placement. Plan text never attaches a
 * project: every key must already be a ready member in the host record.
 */
export function lintPlanMembers(doc: XBriefDocument, options: QualityLintOptions = {}): QualityIssue[] {
  const issues: QualityIssue[] = [];
  const issueId = (options.issueId ?? doc.plan.id ?? '').toUpperCase();
  const active = doc.plan.items.filter(item => item.status !== 'cancelled');
  for (const item of active) {
    for (const prereq of item.releasePrereqs ?? []) {
      if (issueId && prereq.issue.toUpperCase() === issueId) {
        issues.push(issue(item.id, 'release-same-issue', `Item ${item.id} waits for release ${prereq.project}:${prereq.issue}:${prereq.tag} of its own issue ${issueId}. A same-issue release cannot exist until every task of the issue finishes; use a blocks edge instead.`));
      }
    }
  }
  const declared = doc.plan.memberProjects ?? [];
  const hasReleases = active.some(item => (item.releasePrereqs?.length ?? 0) > 0);
  const ctx = options.members;
  if (!ctx) {
    if (declared.length > 1 || hasReleases || active.some(item => item.repo !== undefined)) {
      issues.push(issue(null, 'members-unchecked', `The plan names member projects, item repos or release waits, but no host membership record was checked for ${issueId || 'this issue'}.`));
    }
    return issues;
  }

  if (ctx.readyKeys) {
    const ready = ctx.readyKeys;
    if (declared.length !== ready.length || declared.some((key, index) => key !== ready[index])) {
      issues.push(issue(null, 'member-projects-mismatch', `plan.memberProjects must be exactly the ready member projects of ${issueId} in host-record order: ${keyList(ready)}. Got: ${keyList(declared)}.`));
    }
    for (const item of active) {
      if (item.repo === undefined) {
        issues.push(issue(item.id, 'item-repo-missing', `Item ${item.id} names no repo. Every task of a spanning issue names one ready member project: ${keyList(ready)}.`));
      } else if (!ready.includes(item.repo)) {
        issues.push(issue(item.id, 'item-repo-foreign', `Item ${item.id} repo ${item.repo} is not a ready member project of ${issueId} (ready: ${keyList(ready)}).`));
      }
    }
    for (const key of ready) {
      if (!active.some(item => item.repo === key)) {
        issues.push(issue(null, 'member-without-items', `Member project ${key} has no actionable item. Add a task for ${key} or detach it.`));
      }
    }
    return issues;
  }

  if (declared.length > 1) {
    issues.push(issue(null, 'member-projects-unbacked', `plan.memberProjects lists ${keyList(declared)}, but ${issueId} has no host record with those members. Attach them to the issue first; plan text never attaches a project.`));
  } else if (declared.length === 1 && declared[0] !== ctx.home) {
    issues.push(issue(null, 'member-projects-mismatch', `plan.memberProjects for a single-project issue may list only its home ${ctx.home ?? '(unresolved)'}. Got: ${keyList(declared)}.`));
  }
  for (const item of active) {
    if (item.repo !== undefined && item.repo !== ctx.home) {
      issues.push(issue(item.id, 'item-repo-foreign', `Item ${item.id} repo ${item.repo} is not the home project ${ctx.home ?? '(unresolved)'} of ${issueId}, which spans no other project.`));
    }
  }
  return issues;
}

/** PAN-7864: what the items own and assume about each other must fit together. */
function lintOwnership(doc: XBriefDocument): QualityIssue[] {
  return checkOwnership(doc).issues.map(({ rule, severity, itemIds, message }) => ({
    itemId: itemIds.length === 1 ? itemIds[0]! : null,
    rule,
    message,
    severity,
  }));
}

/** PAN-8090: `wi-<number>` for an item and `wi-<number>.ac<number>` for its children, which are commit trailers too. */
export function lintNumberedItemIds(doc: XBriefDocument, options: QualityLintOptions = {}): QualityIssue[] {
  if (!options.numberedItemIds) return [];
  return doc.plan.items.flatMap((item) => {
    const wrong = !/^wi-\d+$/.test(item.id) ? item.id
      : subItemsOf(item).map(({ id }) => id).find((id) => !/^wi-\d+\.ac\d+$/.test(id));
    return wrong === undefined ? [] : [issue(item.id, 'item-id-not-numbered', `Item id ${wrong} is not wi-<number> (wi-<number>.ac<number> for a criterion). This project keeps its tickets apart from its code, and item ids are in every commit.`)];
  });
}

export function lintPlanQuality(doc: XBriefDocument, options: QualityLintOptions = {}): QualityIssue[] {
  return [
    ...lintProjectedSurface(doc),
    ...doc.plan.items.flatMap(item => item.status === 'cancelled' ? [] : lintItem(item, options.scopeKind)),
    ...lintDocumentReferences(doc),
    ...lintExpectedBehaviors(doc).map(problem => issue(null, problem.rule, problem.message)),
    ...lintDocsCoverage(doc),
    ...lintTraceCoverage(doc, options.prdText),
    ...lintOverlapAudit(doc, options),
    ...lintPlanMembers(doc, options),
    ...lintOwnership(doc),
    ...lintNumberedItemIds(doc, options),
  ];
}

export function formatQualityIssues(issues: QualityIssue[]): string[] {
  const grouped = new Map<string, QualityIssue[]>();
  for (const issue of issues) {
    const key = issue.itemId ?? '<plan>';
    grouped.set(key, [...(grouped.get(key) ?? []), issue]);
  }

  const lines: string[] = [];
  for (const [itemId, itemIssues] of grouped) {
    lines.push(`${itemId}:`);
    for (const issue of itemIssues) {
      lines.push(`  [${issue.severity}] ${issue.rule}: ${issue.message}`);
    }
  }
  return lines;
}

export function assertPlanQuality(doc: XBriefDocument, options: QualityLintOptions = {}): QualityIssue[] {
  const issues = lintPlanQuality(doc, options);
  const errors = issues.filter(issue => issue.severity === 'error');
  if (errors.length > 0) {
    throw new PlanQualityLintError(issues);
  }
  return issues;
}
