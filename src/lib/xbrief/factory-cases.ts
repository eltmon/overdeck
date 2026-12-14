/**
 * Protected scenario references for xBRIEF acceptance criteria (PAN-6512).
 *
 * A scenario is one protected, versioned user scenario: an ID, a title, a
 * human version label, the expected result, an owner, a criticality, an
 * environment and a runner path. Projects list their scenarios in the
 * manifest `.pan/scenarios.json` in the plan home. An acceptance-criterion
 * sub-item names the scenario it proves with `metadata.scenario: "<id>"`, and
 * finalize pins it with `metadata.scenarioDigest`.
 *
 * Trust model: the manifest is read only at the base revision
 * (`origin/<base branch>`, else the local `<base branch>`), never from the
 * working tree. A candidate branch can edit its own copy of the manifest and
 * its own plan, but neither is read for scenario values: resolution copies
 * expected result, owner, criticality, environment and runner path from the
 * base-revision manifest only, and ignores every other key on the sub-item.
 * So a candidate edit cannot lower criticality, replace the expected result
 * or redirect the runner.
 *
 * Scenario digest: `"sha256:" + hex(sha256(canonicalJson(entry)))`, where
 * `entry` is the manifest object exactly as parsed (unknown fields included)
 * and `canonicalJson` is JSON with object keys sorted recursively and no
 * whitespace. PAN-6513 and PAN-6514 key receipts on this exact string.
 *
 * Resolution has no pass state. It returns `pinned`, `unknown` or `none`, and
 * `unknown` (missing manifest, unknown ID, missing owner, changed digest) is
 * never a pass.
 *
 * This module is pure: no file or process I/O. The git reads live in
 * `factory-cases-load.ts`.
 */

import { createHash } from 'node:crypto';
import { subItemsOf, type XBriefDocument, type XBriefItem, type XBriefSubItem } from './types.js';
import type { QualityIssue } from './quality-lint.js';

export const SCENARIO_MANIFEST_PATH = '.pan/scenarios.json';

export type ScenarioCriticality = 'critical' | 'high' | 'medium' | 'low';

export interface TrustedScenario {
  id: string;
  title: string;
  version: string;
  expected: string;
  owner: string | null;
  criticality: ScenarioCriticality;
  environment: string;
  runner: { path: string };
}

export interface ScenarioManifestEntry {
  scenario: TrustedScenario;
  digest: string;
}

export interface ScenarioManifest {
  version: 1;
  entries: readonly ScenarioManifestEntry[];
}

export type TrustedManifestResult =
  | { status: 'absent'; baseRef: string; baseCommit: string }
  | { status: 'unavailable'; reason: 'no-base-ref' | 'bad-base-branch' | 'plan-home-unresolved' | 'git-failed'; detail: string }
  | { status: 'invalid'; baseRef: string; baseCommit: string; errors: string[] }
  | { status: 'loaded'; baseRef: string; baseCommit: string; manifest: ScenarioManifest };

export interface CriterionScenarioRef {
  id: string;
  digest?: string;
  valid: boolean;
}

export type ScenarioUnknownReason =
  | 'invalid-ref'
  | 'no-manifest'
  | 'manifest-unavailable'
  | 'manifest-invalid'
  | 'not-found'
  | 'missing-owner'
  | 'changed';

export type ScenarioResolution =
  | { status: 'none' }
  | { status: 'pinned'; scenario: TrustedScenario; digest: string; baseCommit: string }
  | { status: 'unknown'; scenarioId: string; reason: ScenarioUnknownReason; detail: string };

export const SCENARIO_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const RUNNER_PATH_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const FORBIDDEN_RUNNER_PREFIXES = ['.git/', '.overdeck/', 'workspaces/'];
const CRITICALITIES: readonly ScenarioCriticality[] = ['critical', 'high', 'medium', 'low'];
const REQUIRED_STRING_FIELDS = ['title', 'version', 'expected', 'environment'] as const;

/** JSON with object keys sorted recursively and no whitespace; arrays keep their order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((element) => canonicalJson(element === undefined ? null : element)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** `"sha256:<hex>"` over the canonical JSON of a manifest entry as parsed. */
export function scenarioDigest(entry: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(entry)).digest('hex')}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTrustedRunnerPath(path: string): boolean {
  if (!RUNNER_PATH_PATTERN.test(path)) return false;
  if (path.includes('//')) return false;
  if (path.split('/').includes('..')) return false;
  return !FORBIDDEN_RUNNER_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function parseEntry(raw: unknown, index: number, errors: string[]): TrustedScenario | null {
  const where = `scenarios[${index}]`;
  if (!isRecord(raw)) {
    errors.push(`${where} is not an object`);
    return null;
  }
  const before = errors.length;
  const id = raw.id;
  if (typeof id !== 'string' || !SCENARIO_ID_PATTERN.test(id)) {
    errors.push(`${where}.id is missing or does not match ${SCENARIO_ID_PATTERN.source}`);
  }
  for (const field of REQUIRED_STRING_FIELDS) {
    const value = raw[field];
    if (typeof value !== 'string' || value.trim() === '') errors.push(`${where}.${field} must be a non-empty string`);
  }
  const criticality = raw.criticality;
  if (typeof criticality !== 'string' || !CRITICALITIES.includes(criticality as ScenarioCriticality)) {
    errors.push(`${where}.criticality must be one of ${CRITICALITIES.join(', ')}`);
  }
  const runner = raw.runner;
  const runnerPath = isRecord(runner) ? runner.path : undefined;
  if (typeof runnerPath !== 'string' || !isTrustedRunnerPath(runnerPath)) {
    errors.push(`${where}.runner.path is missing or is not a trusted repository-relative path`);
  }
  const owner = raw.owner;
  if (owner !== undefined && owner !== null && typeof owner !== 'string') {
    errors.push(`${where}.owner must be a string`);
  }
  if (errors.length > before) return null;
  return {
    id: id as string,
    title: raw.title as string,
    version: raw.version as string,
    expected: raw.expected as string,
    owner: typeof owner === 'string' && owner.trim() !== '' ? owner : null,
    criticality: criticality as ScenarioCriticality,
    environment: raw.environment as string,
    runner: { path: runnerPath as string },
  };
}

/**
 * Parses manifest text. Any problem (invalid JSON, `version` other than 1, a
 * duplicate or malformed ID, a missing required field, a bad criticality or an
 * untrusted runner path) makes the whole manifest invalid. Error messages name
 * entry positions and validated IDs only, never untrusted manifest text.
 */
export function parseScenarioManifest(raw: string): { ok: true; manifest: ScenarioManifest } | { ok: false; errors: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, errors: ['manifest is not valid JSON'] };
  }
  if (!isRecord(parsed)) return { ok: false, errors: ['manifest must be a JSON object'] };
  const errors: string[] = [];
  if (parsed.version !== 1) errors.push('manifest version must be the number 1');
  if (!Array.isArray(parsed.scenarios)) {
    errors.push('manifest scenarios must be an array');
    return { ok: false, errors };
  }
  const entries: ScenarioManifestEntry[] = [];
  const seen = new Set<string>();
  parsed.scenarios.forEach((rawEntry, index) => {
    const scenario = parseEntry(rawEntry, index, errors);
    if (!scenario) return;
    if (seen.has(scenario.id)) {
      errors.push(`duplicate scenario id ${JSON.stringify(scenario.id)} at scenarios[${index}]`);
      return;
    }
    seen.add(scenario.id);
    entries.push({ scenario, digest: scenarioDigest(rawEntry) });
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, manifest: { version: 1, entries } };
}

/** True for items whose criteria are inactive: status cancelled or deferred, or metadata.deferred. */
export function isDeferredOrCancelledItem(item: XBriefItem): boolean {
  const status = String(item.status);
  return status === 'cancelled'
    || status === 'deferred'
    || item.metadata?.deferred === true;
}

/**
 * Reads only `metadata.scenario` and `metadata.scenarioDigest`. Returns
 * undefined when `metadata.scenario` is absent; a present value that is not a
 * string or fails the scenario-ID pattern yields `valid: false`. Never throws.
 */
export function readCriterionScenarioRef(sub: XBriefSubItem): CriterionScenarioRef | undefined {
  const metadata = sub.metadata;
  if (!metadata || metadata.scenario === undefined) return undefined;
  const value = metadata.scenario;
  const id = typeof value === 'string' ? value : describeNonString(value);
  const valid = typeof value === 'string' && SCENARIO_ID_PATTERN.test(value);
  const pin = metadata.scenarioDigest;
  // A non-string pin can never equal a digest, so it resolves `changed` and the planner deletes it.
  const digest = pin === undefined ? undefined : typeof pin === 'string' ? pin : `<non-string ${describeNonString(pin)}>`;
  return { id, ...(digest !== undefined ? { digest } : {}), valid };
}

/** A safe label for a non-string metadata value; never calls the value's own toString. */
function describeNonString(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return Array.isArray(value) ? '[array]' : `[${typeof value}]`;
}

/** Keys (scenarioPinKey) shared by more than one active AC sub-item. A pin keyed on one of them could land on the wrong criterion. */
function duplicateCriterionKeys(doc: XBriefDocument): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of doc.plan.items ?? []) {
    if (isDeferredOrCancelledItem(item)) continue;
    for (const sub of subItemsOf(item)) {
      if (sub.metadata?.kind !== 'acceptance_criterion') continue;
      const key = scenarioPinKey(item.id, sub.id);
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
    }
  }
  return duplicates;
}

/** Scenario references on the active AC sub-items of a plan, in document order. */
export function collectScenarioRefs(doc: XBriefDocument): Array<{ itemId: string; subItemId: string; ref: CriterionScenarioRef }> {
  const refs: Array<{ itemId: string; subItemId: string; ref: CriterionScenarioRef }> = [];
  for (const item of doc.plan.items ?? []) {
    if (isDeferredOrCancelledItem(item)) continue;
    for (const sub of subItemsOf(item)) {
      if (sub.metadata?.kind !== 'acceptance_criterion') continue;
      const ref = readCriterionScenarioRef(sub);
      if (ref) refs.push({ itemId: item.id, subItemId: sub.id, ref });
    }
  }
  return refs;
}

/**
 * Resolves a criterion's reference against the trusted manifest. Scenario
 * values come only from the manifest. There is no pass state: any problem is
 * `unknown`.
 */
export function resolveScenario(criterion: { scenario?: CriterionScenarioRef }, manifest: TrustedManifestResult): ScenarioResolution {
  const ref = criterion.scenario;
  if (!ref) return { status: 'none' };
  const unknown = (reason: ScenarioUnknownReason, detail: string): ScenarioResolution =>
    ({ status: 'unknown', scenarioId: ref.id, reason, detail });
  if (!ref.valid) return unknown('invalid-ref', `scenario reference does not match ${SCENARIO_ID_PATTERN.source}`);
  switch (manifest.status) {
    case 'absent':
      return unknown('no-manifest', `${SCENARIO_MANIFEST_PATH} does not exist at ${manifest.baseRef} (${manifest.baseCommit})`);
    case 'unavailable':
      return unknown('manifest-unavailable', `${manifest.reason}: ${manifest.detail}`);
    case 'invalid':
      return unknown('manifest-invalid', manifest.errors.join('; '));
    case 'loaded':
      break;
  }
  const entry = manifest.manifest.entries.find((candidate) => candidate.scenario.id === ref.id);
  if (!entry) return unknown('not-found', `scenario is not in ${SCENARIO_MANIFEST_PATH} at ${manifest.baseRef} (${manifest.baseCommit})`);
  if (entry.scenario.owner === null) return unknown('missing-owner', 'scenario has no owner in the trusted manifest');
  if (ref.digest !== undefined && ref.digest !== entry.digest) {
    return unknown('changed', `pinned ${ref.digest} differs from current ${entry.digest}`);
  }
  return { status: 'pinned', scenario: entry.scenario, digest: entry.digest, baseCommit: manifest.baseCommit };
}

function manifestIssue(manifest: TrustedManifestResult): QualityIssue | null {
  switch (manifest.status) {
    case 'absent':
      return {
        itemId: null,
        rule: 'scenario-manifest-missing',
        message: `The plan references protected scenarios, but ${SCENARIO_MANIFEST_PATH} does not exist at ${manifest.baseRef} (${manifest.baseCommit}). Add it to the base branch through a normal PR, or remove the references.`,
        severity: 'error',
      };
    case 'unavailable':
      return {
        itemId: null,
        rule: 'scenario-manifest-unavailable',
        message: `The trusted scenario manifest is unavailable (${manifest.reason}): ${manifest.detail}`,
        severity: 'error',
      };
    case 'invalid':
      return {
        itemId: null,
        rule: 'scenario-manifest-invalid',
        message: `${SCENARIO_MANIFEST_PATH} at ${manifest.baseRef} (${manifest.baseCommit}) is invalid: ${manifest.errors.join('; ')}`,
        severity: 'error',
      };
    case 'loaded':
      return null;
  }
}

/**
 * Planning-time errors for a plan's scenario references. A plan without
 * references yields no issues. Manifest-level problems are reported once per
 * plan with `itemId: null`.
 */
export function lintPlanScenarioRefs(doc: XBriefDocument, manifest: TrustedManifestResult): QualityIssue[] {
  const refs = collectScenarioRefs(doc);
  if (refs.length === 0) return [];
  const issues: QualityIssue[] = [];
  const label = (subItemId: string, id: string) => `AC ${JSON.stringify(subItemId)} scenario ${JSON.stringify(id)}`;
  const duplicates = duplicateCriterionKeys(doc);
  const reportedDuplicates = new Set<string>();
  for (const { itemId, subItemId, ref } of refs) {
    if (!ref.valid) {
      issues.push({
        itemId,
        rule: 'scenario-ref-invalid',
        message: `${label(subItemId, ref.id)}: metadata.scenario must be a scenario ID matching ${SCENARIO_ID_PATTERN.source}, never a path.`,
        severity: 'error',
      });
    }
    const key = scenarioPinKey(itemId, subItemId);
    if (duplicates.has(key) && !reportedDuplicates.has(key)) {
      reportedDuplicates.add(key);
      issues.push({
        itemId,
        rule: 'scenario-ref-duplicate',
        message: `AC ${JSON.stringify(subItemId)}: more than one acceptance criterion under this item has this ID, so its scenario pin is ambiguous. Give each criterion a unique ID.`,
        severity: 'error',
      });
    }
  }
  if (!refs.some(({ ref }) => ref.valid)) return issues;
  const level = manifestIssue(manifest);
  if (level) {
    issues.push(level);
    return issues;
  }
  for (const { itemId, subItemId, ref } of refs) {
    if (!ref.valid) continue;
    const resolution = resolveScenario({ scenario: ref }, manifest);
    if (resolution.status !== 'unknown') continue;
    if (resolution.reason === 'not-found') {
      issues.push({ itemId, rule: 'scenario-unknown', message: `${label(subItemId, ref.id)}: ${resolution.detail}.`, severity: 'error' });
    } else if (resolution.reason === 'missing-owner') {
      issues.push({ itemId, rule: 'scenario-owner-missing', message: `${label(subItemId, ref.id)}: ${resolution.detail}. Add an owner on the base branch.`, severity: 'error' });
    } else if (resolution.reason === 'changed') {
      issues.push({
        itemId,
        rule: 'scenario-changed',
        message: `${label(subItemId, ref.id)}: the scenario changed since it was pinned (${resolution.detail}). Delete metadata.scenarioDigest on this criterion to re-pin it.`,
        severity: 'error',
      });
    }
  }
  return issues;
}

/** Pin-map key. AC sub-item IDs are not enforced unique across items, so the key includes the parent item ID. */
export function scenarioPinKey(itemId: string, subItemId: string): string {
  return `${itemId}\u0000${subItemId}`;
}

/** Digests to stamp: only references that resolve `pinned` and do not carry a `scenarioDigest` yet. */
export function planScenarioPins(doc: XBriefDocument, manifest: TrustedManifestResult): Map<string, string> {
  const pins = new Map<string, string>();
  const duplicates = duplicateCriterionKeys(doc);
  for (const { itemId, subItemId, ref } of collectScenarioRefs(doc)) {
    if (ref.digest !== undefined || duplicates.has(scenarioPinKey(itemId, subItemId))) continue;
    const resolution = resolveScenario({ scenario: ref }, manifest);
    if (resolution.status === 'pinned') pins.set(scenarioPinKey(itemId, subItemId), resolution.digest);
  }
  return pins;
}

/** Returns a deep copy with `metadata.scenarioDigest` stamped per pin. Never mutates the input or overwrites an existing pin. */
export function applyScenarioPins(doc: XBriefDocument, pins: ReadonlyMap<string, string>): XBriefDocument {
  const copy = structuredClone(doc);
  if (pins.size === 0) return copy;
  for (const item of copy.plan.items ?? []) {
    for (const sub of subItemsOf(item)) {
      const digest = pins.get(scenarioPinKey(item.id, sub.id));
      const metadata = sub.metadata;
      if (digest === undefined || metadata?.kind !== 'acceptance_criterion' || metadata.scenario === undefined || metadata.scenarioDigest !== undefined) continue;
      metadata.scenarioDigest = digest;
    }
  }
  return copy;
}
