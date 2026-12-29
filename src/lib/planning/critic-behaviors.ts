/**
 * The texts of the two critic steps (PAN-7863). Pure: no I/O.
 *
 * Step 1: the critic gets the request and the protected scenarios, without the
 * draft, and reports a list of expected behaviors. Step 2: it gets the draft
 * and reports the critique plus one block that compares its list with the plan.
 * `resolveCriticBehaviors` turns both into entries for the plan; whatever the
 * critic could not prove stays open.
 *
 * A model writes both reports, so every reader here tolerates any text.
 */
import { buildTrackerTextEnvelope } from '../tracker/untrusted-text.js';
import { normalizeBehaviorText, parseExpectedBehaviors, readExpectedBehaviors, resolveBehaviorLink } from '../xbrief/expected-behaviors.js';
import type { ScenarioCriticality, TrustedScenario } from '../xbrief/factory-cases.js';
import type { ExpectedBehavior, XBriefDocument } from '../xbrief/types.js';
import type { IssueRequest } from './issue-request.js';

export const MAX_CRITIC_BEHAVIORS = 12;
export const MAX_BRIEF_SCENARIOS = 100;

const COVERAGE_FENCE = 'json coverage';
const BEHAVIORS_FENCE = 'json expected-behaviors';
const CRITICALITY_ORDER: Record<ScenarioCriticality, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** Step 1: the role text, the request and the scenarios. Nothing from the draft. */
export function buildCriticRequestBrief(input: {
  roleText: string;
  issueId: string;
  round: 1 | 2;
  request: IssueRequest;
  scenarios: readonly TrustedScenario[];
  /** The list of round 1, so that the critic keeps its IDs. */
  known: readonly ExpectedBehavior[];
}): string {
  const scenarios = [...input.scenarios].sort((a, b) => CRITICALITY_ORDER[a.criticality] - CRITICALITY_ORDER[b.criticality]);
  const left = scenarios.length - MAX_BRIEF_SCENARIOS;
  return [
    input.roleText.trimEnd(),
    '---',
    `Issue: ${input.issueId}\nCritique round: ${input.round}\n\nThis message starts step 1. You get the draft plan in a second message, after your list.`,
    `The request:\n\n${buildTrackerTextEnvelope({ source: input.request.source, kind: 'issue', text: input.request.text })}`,
    scenarios.length === 0
      ? 'Protected scenarios: none.'
      : [
          'Protected scenarios:\n',
          ...scenarios.slice(0, MAX_BRIEF_SCENARIOS).map((scenario) => `- \`${scenario.id}\` (${scenario.criticality}) ${scenario.title}: ${scenario.expected}`),
          ...(left > 0 ? [`- ${left} less critical scenarios are left out.`] : []),
        ].join('\n'),
    ...(input.known.length > 0
      ? [['Your list from round 1. Use the same ID again for the same result:\n', ...input.known.map((entry) => `- \`${entry.id}\`: ${entry.expected}`)].join('\n')]
      : []),
    'Report your list now. That report ends step 1 only: stay in this session and wait for the second message.',
  ].join('\n\n');
}

/** Step 2: the draft, sent after the first report. */
export function buildCriticDraftMessage(input: { prdRelPath: string; draftJson: string }): string {
  return [
    'Step 2 of the plan critique. Compare the draft plan with the list you reported, and write the critique as your instructions say.',
    `PRD: ${input.prdRelPath}`,
    `Draft xBRIEF:\n\n\`\`\`json\n${input.draftJson}\n\`\`\``,
    `End the critique with one block fenced as \`${COVERAGE_FENCE}\` that holds one result for each entry of your list. Then hand it in with \`pan worker report\`, as you did with the list.`,
  ].join('\n\n');
}

/** The body of the last fenced block with exactly this info string, or null. */
function fencedBlock(text: string, info: string): string | null {
  const lines = text.split(/\r?\n/);
  const start = lines.findLastIndex((line) => line.trim() === `\`\`\`${info}`);
  if (start < 0) return null;
  const length = lines.slice(start + 1).findIndex((line) => line.trim() === '```');
  return length < 0 ? null : lines.slice(start + 1, start + 1 + length).join('\n');
}

function parseArray(text: string | null): unknown[] | null {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The list of step 1. `problem` says what was unusable; the good entries are kept. */
export function parseCriticList(body: string): { list: ExpectedBehavior[]; problem: string | null } {
  const raw = parseArray(fencedBlock(body, 'json') ?? body);
  if (!raw) return { list: [], problem: 'the first report holds no JSON list of expected behaviors' };
  const { behaviors, problems } = parseExpectedBehaviors(
    raw.map((entry) => (entry !== null && typeof entry === 'object' ? { ...entry, foundBy: 'critic', decision: undefined } : entry)),
  );
  const unique = behaviors.filter((entry, index) => behaviors.findIndex(({ id }) => id === entry.id) === index);
  if (unique.length < behaviors.length) problems.push('an ID is used twice; the first entry counts');
  if (unique.length > MAX_CRITIC_BEHAVIORS) problems.push(`${unique.length} entries; only the first ${MAX_CRITIC_BEHAVIORS} count`);
  return { list: unique.slice(0, MAX_CRITIC_BEHAVIORS), problem: problems.length > 0 ? problems.join('; ') : null };
}

export type CriticResult =
  | { id: string; result: 'covered'; item: string; criterion?: string }
  | { id: string; result: 'gap' }
  | { id: string; result: 'excluded'; nonGoal: string }
  | { id: string; result: 'same-as'; behavior: string };

function parseResult(raw: unknown): CriticResult | null {
  if (raw === null || typeof raw !== 'object') return null;
  const { id, result, item, criterion, nonGoal, behavior } = raw as Record<string, unknown>;
  if (typeof id !== 'string') return null;
  if (result === 'gap') return { id, result };
  if (result === 'covered' && typeof item === 'string') return { id, result, item, ...(typeof criterion === 'string' ? { criterion } : {}) };
  if (result === 'excluded' && typeof nonGoal === 'string') return { id, result, nonGoal };
  if (result === 'same-as' && typeof behavior === 'string') return { id, result, behavior };
  return null;
}

/** The comparison of step 2; null when the block is missing or is no list. A bad result in it leaves its entry open. */
export function parseCriticComparison(body: string): { results: CriticResult[] | null; problem: string | null } {
  const raw = parseArray(fencedBlock(body, COVERAGE_FENCE));
  if (!raw) return { results: null, problem: `the critique has no readable \`${COVERAGE_FENCE}\` block` };
  return { results: raw.map(parseResult).filter((result): result is CriticResult => result !== null), problem: null };
}

/**
 * D-5: an `explicit` entry whose quote is not in the request becomes `inferred`,
 * and an entry that names an unknown scenario is dropped.
 */
export function groundBehaviors(
  list: readonly ExpectedBehavior[],
  input: { requestText: string; scenarioIds: ReadonlySet<string> },
): ExpectedBehavior[] {
  const request = normalizeBehaviorText(input.requestText);
  return list.flatMap((entry): ExpectedBehavior[] => {
    if (entry.source.type === 'scenario') return input.scenarioIds.has(entry.source.id) ? [entry] : [];
    if (entry.basis === 'explicit' && !request.includes(normalizeBehaviorText(entry.source.quote))) return [{ ...entry, basis: 'inferred' }];
    return [entry];
  });
}

/**
 * The critic's entries for the plan, each with a decision only when the draft
 * bears it out: an active item or criterion, or a quote that is in the
 * NonGoals. An entry that the plan already lists under another ID is left out.
 */
export function resolveCriticBehaviors(
  list: readonly ExpectedBehavior[],
  results: readonly CriticResult[],
  doc: XBriefDocument,
): ExpectedBehavior[] {
  const nonGoals = normalizeBehaviorText(doc.plan.narratives?.NonGoals ?? '');
  const planned = new Set(readExpectedBehaviors(doc).behaviors.map((entry) => entry.id));
  return list.flatMap((entry): ExpectedBehavior[] => {
    const result = results.find((candidate) => candidate.id === entry.id);
    if (result?.result === 'same-as' && planned.has(result.behavior)) return [];
    if (result?.result === 'covered') {
      const { item, criterion } = result;
      const link = { item, ...(criterion !== undefined ? { criterion } : {}) };
      if (resolveBehaviorLink(doc, link)) return [{ ...entry, decision: { type: 'covered', ...link } }];
    }
    if (result?.result === 'excluded') {
      const quote = normalizeBehaviorText(result.nonGoal);
      if (quote !== '' && nonGoals.includes(quote)) return [{ ...entry, decision: { type: 'excluded', reason: `NonGoal: ${result.nonGoal.trim()}` } }];
    }
    return [entry];
  });
}

/** The block that ends a critique file. */
export function writeBehaviorBlock(entries: readonly ExpectedBehavior[]): string {
  return `\`\`\`${BEHAVIORS_FENCE}\n${JSON.stringify(entries, null, 2)}\n\`\`\``;
}

/** The entries of a critique file. One without the block, from before this format, has none. */
export function readBehaviorBlock(critiqueText: string): ExpectedBehavior[] {
  return parseExpectedBehaviors(parseArray(fencedBlock(critiqueText, BEHAVIORS_FENCE)) ?? undefined).behaviors;
}
