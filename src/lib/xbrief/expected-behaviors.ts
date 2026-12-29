/**
 * Expected behaviors of a plan (PAN-7863): what the request must lead to,
 * recorded in `plan.metadata.expectedBehaviors` with a link to the item or
 * criterion that covers each one, or a reason why it is out of scope.
 *
 * An entry is open while no active item or criterion covers it and nobody
 * excluded it with a reason. An open `explicit` entry is a lint error; an open
 * `inferred` one stays visible as "no owner" for the person who approves.
 *
 * This module is pure and imports only `types.ts`: `quality-lint.ts` imports it.
 */
import { isDeferredOrCancelledItem, subItemsOf, type ExpectedBehavior, type XBriefDocument, type XBriefItem, type XBriefSubItem } from './types.js';

export const BEHAVIOR_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface BehaviorOwner {
  item: string;
  itemTitle: string;
  criterion?: string;
  criterionTitle?: string;
}

export interface BehaviorRow {
  id: string;
  expected: string;
  basis: ExpectedBehavior['basis'];
  source: ExpectedBehavior['source'];
  foundBy: ExpectedBehavior['foundBy'];
  state: 'covered' | 'excluded' | 'open';
  owner: BehaviorOwner | null;
  /** Why it is out of scope; only when `state` is `excluded`. */
  reason?: string;
  /** The planner added the owning criterion for this behavior. */
  added?: true;
}

export interface BehaviorProblem {
  rule: string;
  message: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function parseSource(raw: unknown): ExpectedBehavior['source'] | null {
  if (!isRecord(raw)) return null;
  if (raw.type === 'request' && isText(raw.quote)) return { type: 'request', quote: raw.quote };
  if (raw.type === 'scenario' && isText(raw.id)) return { type: 'scenario', id: raw.id };
  return null;
}

/** A missing exclusion reason reads as an empty one, so that its own lint rule reports it. */
function parseDecision(raw: unknown): ExpectedBehavior['decision'] | null {
  if (!isRecord(raw)) return null;
  if (raw.type === 'excluded') return { type: 'excluded', reason: typeof raw.reason === 'string' ? raw.reason : '' };
  if (raw.type !== 'covered' || !isText(raw.item)) return null;
  if (raw.criterion !== undefined && !isText(raw.criterion)) return null;
  if (raw.added !== undefined && raw.added !== true) return null;
  return {
    type: 'covered',
    item: raw.item,
    ...(raw.criterion !== undefined ? { criterion: raw.criterion } : {}),
    ...(raw.added ? { added: true as const } : {}),
  };
}

function parseBehavior(raw: unknown, index: number, problems: string[]): ExpectedBehavior | null {
  if (!isRecord(raw)) {
    problems.push(`expectedBehaviors[${index}] is not an object`);
    return null;
  }
  const where = `expectedBehaviors[${index}]${typeof raw.id === 'string' ? ` ${JSON.stringify(raw.id)}` : ''}`;
  const before = problems.length;
  if (typeof raw.id !== 'string' || !BEHAVIOR_ID_PATTERN.test(raw.id)) problems.push(`${where}: id must match ${BEHAVIOR_ID_PATTERN.source}`);
  if (!isText(raw.expected)) problems.push(`${where}: expected must be a non-empty string`);
  if (raw.basis !== 'explicit' && raw.basis !== 'inferred') problems.push(`${where}: basis must be "explicit" or "inferred"`);
  if (raw.foundBy !== 'planner' && raw.foundBy !== 'critic') problems.push(`${where}: foundBy must be "planner" or "critic"`);
  const source = parseSource(raw.source);
  if (!source) problems.push(`${where}: source must be {"type":"request","quote":"<text>"} or {"type":"scenario","id":"<scenario>"}`);
  const decision = raw.decision === undefined ? undefined : parseDecision(raw.decision);
  if (decision === null) problems.push(`${where}: decision must be {"type":"covered","item":"<item>","criterion":"<item>.acN","added":true}, where criterion and added are optional, or {"type":"excluded","reason":"<why>"}`);
  if (problems.length > before) return null;
  return {
    id: raw.id as string,
    expected: raw.expected as string,
    basis: raw.basis as ExpectedBehavior['basis'],
    source: source!,
    foundBy: raw.foundBy as ExpectedBehavior['foundBy'],
    ...(decision ? { decision } : {}),
  };
}

/** The well-formed entries, and one text per problem that kept another entry out. Never throws. */
export function readExpectedBehaviors(doc: XBriefDocument): { behaviors: ExpectedBehavior[]; problems: string[] } {
  const metadata: unknown = doc?.plan?.metadata;
  return parseExpectedBehaviors(isRecord(metadata) ? metadata.expectedBehaviors : undefined);
}

/** The same for a list that is not in a plan. An absent list is an empty one. */
export function parseExpectedBehaviors(raw: unknown): { behaviors: ExpectedBehavior[]; problems: string[] } {
  if (raw === undefined) return { behaviors: [], problems: [] };
  if (!Array.isArray(raw)) return { behaviors: [], problems: ['expectedBehaviors must be an array'] };
  const problems: string[] = [];
  const behaviors = raw
    .map((entry, index) => parseBehavior(entry, index, problems))
    .filter((entry): entry is ExpectedBehavior => entry !== null);
  return { behaviors, problems };
}

function activeItems(doc: XBriefDocument): XBriefItem[] {
  return Array.isArray(doc?.plan?.items) ? doc.plan.items.filter(item => !isDeferredOrCancelledItem(item)) : [];
}

function activeCriteria(item: XBriefItem): XBriefSubItem[] {
  return subItemsOf(item).filter(sub => sub.metadata?.kind === 'acceptance_criterion' && !isDeferredOrCancelledItem(sub));
}

function ownerOf(item: XBriefItem, criterion?: XBriefSubItem): BehaviorOwner {
  return {
    item: item.id,
    itemTitle: item.title,
    ...(criterion ? { criterion: criterion.id, criterionTitle: criterion.title } : {}),
  };
}

/** The active item, or its active criterion, that a link names; null when either is missing or inactive. */
export function resolveBehaviorLink(doc: XBriefDocument, link: { item: string; criterion?: string }): BehaviorOwner | null {
  const item = activeItems(doc).find(candidate => candidate.id === link.item);
  if (!item) return null;
  if (link.criterion === undefined) return ownerOf(item);
  const criterion = activeCriteria(item).find(candidate => candidate.id === link.criterion);
  return criterion ? ownerOf(item, criterion) : null;
}

/** The active criterion that proves a protected scenario (`metadata.scenario`). */
function scenarioOwner(doc: XBriefDocument, scenarioId: string): BehaviorOwner | null {
  for (const item of activeItems(doc)) {
    const criterion = activeCriteria(item).find(candidate => candidate.metadata?.scenario === scenarioId);
    if (criterion) return ownerOf(item, criterion);
  }
  return null;
}

function rowOf(doc: XBriefDocument, behavior: ExpectedBehavior): BehaviorRow {
  const { id, expected, basis, source, foundBy, decision } = behavior;
  const base = { id, expected, basis, source, foundBy };
  if (decision?.type === 'excluded' && decision.reason.trim() !== '') {
    return { ...base, state: 'excluded', owner: null, reason: decision.reason };
  }
  let owner: BehaviorOwner | null = null;
  if (decision?.type === 'covered') owner = resolveBehaviorLink(doc, decision);
  else if (!decision && source.type === 'scenario') owner = scenarioOwner(doc, source.id);
  if (!owner) return { ...base, state: 'open', owner: null };
  return { ...base, state: 'covered', owner, ...(decision?.type === 'covered' && decision.added ? { added: true as const } : {}) };
}

/** One row per well-formed entry, in plan order. */
export function behaviorRows(doc: XBriefDocument): BehaviorRow[] {
  return readExpectedBehaviors(doc).behaviors.map(behavior => rowOf(doc, behavior));
}

/**
 * Adds the critic's entries to a plan (PAN-7863). An entry that the plan already
 * holds, by ID or by the same expected text, is not added; it only gives its
 * decision to an entry that is still open. `newlyOpen` are the added entries
 * that nobody has decided. `doc` is the given object when nothing changed.
 */
export function mergeCriticBehaviors(
  doc: XBriefDocument,
  found: readonly ExpectedBehavior[],
): { doc: XBriefDocument; added: ExpectedBehavior[]; newlyOpen: BehaviorRow[] } {
  const raw: unknown = doc.plan.metadata?.expectedBehaviors;
  // The raw entries stay as they are: a malformed one is for the lint to report.
  const entries: unknown[] = Array.isArray(raw) ? [...raw] : [];
  const added: ExpectedBehavior[] = [];
  let changed = false;
  for (const entry of found) {
    const { decision, ...undecided } = entry;
    // The plan can have changed since the critic read it.
    const holds = decision !== undefined && rowOf(doc, entry).state !== 'open';
    const index = entries.findIndex(candidate => isRecord(candidate)
      && (candidate.id === entry.id
        || (typeof candidate.expected === 'string' && normalizeBehaviorText(candidate.expected) === normalizeBehaviorText(entry.expected))));
    if (index < 0) {
      const next = holds ? entry : undecided;
      entries.push(next);
      added.push(next);
      changed = true;
      continue;
    }
    const [known] = parseExpectedBehaviors([entries[index]]).behaviors;
    if (!holds || !known || rowOf(doc, known).state !== 'open') continue;
    entries[index] = { ...known, decision };
    changed = true;
  }
  if (!changed) return { doc, added, newlyOpen: [] };
  const merged: XBriefDocument = {
    ...doc,
    plan: { ...doc.plan, metadata: { ...doc.plan.metadata, expectedBehaviors: entries as ExpectedBehavior[] } },
  };
  const addedIds = new Set(added.map(entry => entry.id));
  return { doc: merged, added, newlyOpen: behaviorRows(merged).filter(row => row.state === 'open' && addedIds.has(row.id)) };
}

/** What finalize and the server door refuse. A plan without the field has no problems. */
export function lintExpectedBehaviors(doc: XBriefDocument): BehaviorProblem[] {
  const { behaviors, problems: invalid } = readExpectedBehaviors(doc);
  const problems: BehaviorProblem[] = invalid.map(message => ({ rule: 'behavior-invalid', message }));
  const seen = new Set<string>();
  for (const behavior of behaviors) {
    const name = `Expected behavior ${behavior.id}`;
    if (seen.has(behavior.id)) problems.push({ rule: 'behavior-duplicate', message: `${name} is recorded more than once; give each entry its own ID` });
    seen.add(behavior.id);
    const { decision } = behavior;
    if (decision?.type === 'excluded') {
      if (decision.reason.trim() === '') problems.push({ rule: 'behavior-exclusion-reason', message: `${name} is excluded without a reason` });
    } else if (decision?.type === 'covered') {
      const target = decision.criterion === undefined ? `item ${decision.item}` : `criterion ${decision.criterion} of item ${decision.item}`;
      if (!resolveBehaviorLink(doc, decision)) {
        problems.push({ rule: 'behavior-link-unknown', message: `${name} links to ${target}, which is missing, cancelled or deferred` });
      } else if (decision.added && decision.criterion === undefined) {
        problems.push({ rule: 'behavior-link-unknown', message: `${name} sets "added" but names no criterion` });
      }
    } else if (behavior.basis === 'explicit' && rowOf(doc, behavior).state === 'open') {
      problems.push({
        rule: 'behavior-undecided',
        message: `${name} is stated in the request, but nothing covers it: ${oneLine(behavior.expected)}. Set its decision to {"type":"covered","item":"<item>","criterion":"<item>.acN"} or {"type":"excluded","reason":"<why>"}`,
      });
    }
  }
  return problems;
}

/** For comparing texts: whitespace collapsed, case ignored. */
export function normalizeBehaviorText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Issue text on one terminal line, without control characters. */
function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
}

function answerOf(row: BehaviorRow): string {
  if (row.state === 'excluded') return `excluded: ${oneLine(row.reason ?? '')}`;
  if (!row.owner) return 'owner: none';
  const { item, itemTitle, criterion, criterionTitle } = row.owner;
  const owner = criterion === undefined ? `${item} (${oneLine(itemTitle)})` : `${criterion} (${oneLine(criterionTitle ?? '')})`;
  return `owner: ${owner}${row.added ? ', criterion added for this' : ''}`;
}

/** The list for the terminal: a heading with the counts, then two lines per entry, `!` for an open one. */
export function formatExpectedBehaviors(rows: readonly BehaviorRow[]): string[] {
  const count = (state: BehaviorRow['state']) => rows.filter(row => row.state === state).length;
  const lines = [`Expected behavior: ${rows.length} (${count('covered')} covered, ${count('excluded')} excluded, ${count('open')} open)`];
  for (const row of rows) {
    const source = row.source.type === 'request' ? `request "${oneLine(row.source.quote)}"` : `scenario ${oneLine(row.source.id)}`;
    lines.push(`  ${row.state === 'open' ? '!' : ' '} ${row.id}: ${oneLine(row.expected)}`);
    lines.push(`      ${source}; ${row.basis}; found by ${row.foundBy}; ${answerOf(row)}`);
  }
  return lines;
}
