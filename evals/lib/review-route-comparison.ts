// PAN-7867: what does full review find that quick review misses? Both arms review the same frozen
// diffs without tools, and both are scored on their final report with one parser.
// Reads the role prompts; writes nothing, and calls a model only through the runner it is given.
import { formatUsd } from '@overdeck/contracts';
import { loadPromptFile, type PromptScenarioResult, type RunPromptScenarioOptions } from './prompt-harness.js';
import {
  findingMatchesBlocker,
  MAX_DIFF_CHARS,
  parseFindings,
  type ParsedFinding,
  type ReviewRecallCase,
} from './review-recall-scorer.js';

export const COMPARISON_LANES = ['security', 'correctness', 'performance', 'requirements'] as const;
export type ComparisonLane = (typeof COMPARISON_LANES)[number];
/** One quick review, or four lanes and a synthesis. */
export const MODEL_CALLS_PER_CASE = 1 + COMPARISON_LANES.length + 1;

const MAX_TOKENS = 32_000;
/** The invented files are short, so a finding 15 lines away is another finding. */
const SHORT_FILE_LINE_WINDOW = 5;

export type KnownDefect = ReviewRecallCase['blocker'] & { id: string };

export interface ReviewRouteCase {
  /** Names the case in the results. Never part of a prompt: it can name the defect. */
  id: string;
  issue: { id: string; title: string; acceptanceCriteria: string[] };
  diff: string;
  /** True only when `defects` lists every defect of the diff, so any other blocker is false. */
  allDefectsKnown: boolean;
  defects: KnownDefect[];
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

export function parseReviewRouteCase(data: unknown): ReviewRouteCase {
  const c = data as Partial<ReviewRouteCase> | null;
  const fail = (message: string): never => {
    throw new Error(`Invalid review-routes case ${isText(c?.id) ? c.id : '(unknown)'}: ${message}`);
  };
  if (!c || !isText(c.id)) return fail('missing id');
  if (!isText(c.issue?.id) || !isText(c.issue.title) || !isTextList(c.issue.acceptanceCriteria)) return fail('issue needs id, title and acceptanceCriteria');
  if (!isText(c.diff) || c.diff.length > MAX_DIFF_CHARS) return fail(`diff must be text of at most ${MAX_DIFF_CHARS} characters`);
  if (typeof c.allDefectsKnown !== 'boolean') return fail('allDefectsKnown must be true or false');
  if (!Array.isArray(c.defects)) return fail('defects must be a list');
  for (const d of c.defects as Array<Partial<KnownDefect> | null>) {
    const lines = d?.lines;
    if (!isText(d?.id) || !isText(d.title) || !isText(d.file) || !isTextList(d.keywords) || d.keywords.length === 0
      || !Array.isArray(lines) || lines.length === 0 || !lines.every((line) => Number.isInteger(line))) {
      return fail('every defect needs id, title, file, lines and keywords');
    }
  }
  if (new Set(c.defects.map((d) => d.id)).size !== c.defects.length) return fail('defect ids must differ');
  return c as ReviewRouteCase;
}

/** A mined review-recall case: one blocker is known, and the change may have others. */
export function caseFromRecall(c: ReviewRecallCase): ReviewRouteCase {
  return { id: c.id, issue: c.issue, diff: c.diff, allDefectsKnown: false, defects: [{ ...c.blocker, id: 'original-blocker' }] };
}

export interface ArmPrompts {
  quick: RunPromptScenarioOptions;
  lanes: Record<ComparisonLane, RunPromptScenarioOptions>;
  synthesis: (reports: Record<ComparisonLane, string>) => RunPromptScenarioOptions;
}

/** The prompts of both arms. They hold the issue and the diff, and nothing else of the case. */
export function buildArmPrompts({ issue, diff }: Pick<ReviewRouteCase, 'issue' | 'diff'>): ArmPrompts {
  const criteria = issue.acceptanceCriteria.length > 0
    ? `Acceptance criteria:\n${issue.acceptanceCriteria.map((criterion) => `- ${criterion}`).join('\n')}\n\n`
    : '';
  const evalMode = 'Eval mode: you have no tools and no output file. The diff below may be an excerpt of the pull request. Review what it shows, and do not report a requirement as missing only because its implementation is outside the excerpt.';
  const finalReport = 'Run no command and signal no verdict. Write the complete report, in the exact structure of the "Report contract" in your instructions, as your response text. Give every blocking finding its own `### [dimension] title — `path:line`` heading under `## Blocking Findings`, or write None there.';
  const diffBlock = `\`\`\`diff\n${diff}\n\`\`\``;
  const call = (role: string, task: string, output: string, reports = ''): RunPromptScenarioOptions => ({
    system: loadPromptFile(`roles/${role}.md`),
    user: `${task} ${issue.id}: ${issue.title}.\n${criteria}${evalMode} ${output}\n\n${reports}${diffBlock}`,
    maxTokens: MAX_TOKENS,
  });
  const lane = (name: ComparisonLane): RunPromptScenarioOptions =>
    call(`review-${name}`, `You are the ${name} reviewer for`, 'Write your final report, in the exact output format from your instructions, as your response text.');
  return {
    quick: call('review', 'You are the combined reviewer, for all four dimensions, of', finalReport),
    lanes: { security: lane('security'), correctness: lane('correctness'), performance: lane('performance'), requirements: lane('requirements') },
    synthesis: (reports) => call(
      'review',
      'You write the synthesis of the four finished specialist reviews of',
      finalReport,
      COMPARISON_LANES.map((name) => `<report lane="${name}">\n${reports[name]}\n</report>\n\n`).join(''),
    ),
  };
}

/**
 * The blocking findings of a report in the format of roles/review.md. Null when they cannot be
 * read: no `## Blocking Findings` section, a heading in it that is no finding, or text without one.
 */
export function parseFinalReport(text: string): ParsedFinding[] | null {
  const start = /^## Blocking Findings[ \t]*$/im.exec(text);
  if (!start) return null;
  const rest = text.slice(start.index + start[0].length);
  const end = rest.search(/^## /m);
  // `parseFindings` reads headings that start with a severity sign; the contract puts the dimension there.
  const section = (end === -1 ? rest : rest.slice(0, end)).replace(/^###\s+\[[^\]\n]+\]\s+/gm, '### ! ').trim();
  // What stands under this heading blocks, whatever sign the reviewer gave it.
  const findings = parseFindings(section).map((finding) => ({ ...finding, blocking: true }));
  const unread = [...section.matchAll(/^###\s+(\S+)/gm)].some(([, sign]) => !['!', '⊗', '~', '≉', '?'].includes(sign!));
  if (unread) return null;
  if (findings.length === 0 && section !== '' && !/^[-*_\s]*none[.*_\s]*$/i.test(section)) return null;
  return findings;
}

export type IncompleteReason = 'call failed' | 'empty report' | 'cut off' | 'unreadable report';

export interface FinishedArm {
  status: 'finished';
  /** Ids of known defects that no blocking finding names. */
  missedDefects: string[];
  /** Blocking findings that match no known defect; null where not every defect is known. */
  falseBlockers: Array<{ title: string; file: string | null; line: number | null }> | null;
  /** Null when a call has no price. */
  costUsd: number | null;
  /** Full review: the slowest lane and then the synthesis. */
  latencyMs: number;
}

export interface IncompleteArm {
  status: 'incomplete';
  reason: IncompleteReason;
  /** The call that did not finish. */
  call: ComparisonLane | 'combined' | 'synthesis';
}

export type ArmResult = FinishedArm | IncompleteArm;

export interface CaseResult {
  id: string;
  defectCount: number;
  allDefectsKnown: boolean;
  quick: ArmResult;
  full: ArmResult;
}

export interface ComparisonRunner {
  /** `simulated`: the answers are canned, and no model runs. */
  source: 'offline-model-run' | 'simulated';
  run: (options: RunPromptScenarioOptions) => Promise<PromptScenarioResult>;
}

export interface ReviewRouteComparison {
  source: ComparisonRunner['source'];
  model: string | null;
  effort: string | null;
  cases: CaseResult[];
}

function scoreArm(c: ReviewRouteCase, findings: ParsedFinding[], costUsd: number | null, latencyMs: number): FinishedArm {
  const matches = (finding: ParsedFinding, defect: KnownDefect): boolean =>
    findingMatchesBlocker(finding, defect, c.allDefectsKnown ? { lineWindow: SHORT_FILE_LINE_WINDOW } : {});
  return {
    status: 'finished',
    missedDefects: c.defects.filter((defect) => !findings.some((finding) => matches(finding, defect))).map((defect) => defect.id),
    falseBlockers: c.allDefectsKnown
      ? findings.filter((finding) => !c.defects.some((defect) => matches(finding, defect))).map(({ title, file, line }) => ({ title, file, line }))
      : null,
    costUsd,
    latencyMs,
  };
}

const sumOrNull = (values: ReadonlyArray<number | null>): number | null =>
  values.reduce<number | null>((sum, value) => (sum === null || value === null ? null : sum + value), 0);

/** Run both arms on every case, one arm after the other. */
export async function compareReviewRoutes(cases: readonly ReviewRouteCase[], runner: ComparisonRunner): Promise<ReviewRouteComparison> {
  let used: { model: string; effort: string | null } | null = null;

  const call = async (name: IncompleteArm['call'], options: RunPromptScenarioOptions): Promise<PromptScenarioResult | IncompleteArm> => {
    let result: PromptScenarioResult;
    try {
      result = await runner.run(options);
    } catch {
      // The error text can hold a key, so only the fact is kept.
      return { status: 'incomplete', reason: 'call failed', call: name };
    }
    used ??= { model: result.run.model, effort: result.run.effort };
    if (result.run.stopReason === 'max_tokens' || result.run.stopReason === 'max_output_tokens') return { status: 'incomplete', reason: 'cut off', call: name };
    if (result.text.trim() === '') return { status: 'incomplete', reason: 'empty report', call: name };
    return result;
  };

  /** `before`: the lane calls the final report was written from. */
  const finish = (c: ReviewRouteCase, name: IncompleteArm['call'], final: PromptScenarioResult | IncompleteArm, before: PromptScenarioResult[]): ArmResult => {
    if ('status' in final) return final;
    const findings = parseFinalReport(final.text);
    if (!findings) return { status: 'incomplete', reason: 'unreadable report', call: name };
    return scoreArm(
      c,
      findings,
      sumOrNull([...before, final].map(({ run }) => run.costUsd)),
      Math.max(0, ...before.map(({ run }) => run.durationMs)) + final.run.durationMs,
    );
  };

  const runFull = async (c: ReviewRouteCase, prompts: ArmPrompts): Promise<ArmResult> => {
    const lanes = await Promise.all(COMPARISON_LANES.map((name) => call(name, prompts.lanes[name])));
    const done: PromptScenarioResult[] = [];
    for (const lane of lanes) {
      if ('status' in lane) return lane;
      done.push(lane);
    }
    const reports = Object.fromEntries(COMPARISON_LANES.map((name, index) => [name, done[index]!.text])) as Record<ComparisonLane, string>;
    return finish(c, 'synthesis', await call('synthesis', prompts.synthesis(reports)), done);
  };

  const results: CaseResult[] = [];
  for (const c of cases) {
    const prompts = buildArmPrompts(c);
    const quick = finish(c, 'combined', await call('combined', prompts.quick), []);
    const full = await runFull(c, prompts);
    results.push({ id: c.id, defectCount: c.defects.length, allDefectsKnown: c.allDefectsKnown, quick, full });
  }
  const { model, effort } = (used as { model: string; effort: string | null } | null) ?? { model: null, effort: null };
  return { source: runner.source, model, effort, cases: results };
}

function secondsText(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

const costText = (usd: number | null): string => (usd === null ? 'not known' : formatUsd(usd));
const cell = (text: string): string => text.replace(/\s+/g, ' ').replaceAll('|', '\\|');
const table = (rows: ReadonlyArray<readonly [string, string, string]>): string[] =>
  ['| | Quick | Full |', '| --- | --- | --- |', ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`)];

function caseTable(c: CaseResult): string[] {
  const row = (label: string, value: (arm: FinishedArm) => string): [string, string, string] => {
    const text = (arm: ArmResult): string => (arm.status === 'finished' ? value(arm) : `incomplete: ${arm.reason} (${arm.call})`);
    return [label, text(c.quick), text(c.full)];
  };
  return table([
    row('Missed known defects', ({ missedDefects }) => `${missedDefects.length} of ${c.defectCount}${missedDefects.length > 0 ? `: ${missedDefects.join(', ')}` : ''}`),
    row('False blockers', ({ falseBlockers }) => (falseBlockers === null ? 'not known'
      : `${falseBlockers.length}${falseBlockers.length > 0 ? `: ${falseBlockers.map(({ title, file, line }) => `${title} (${file ?? 'no place'}${line === null ? '' : `:${line}`})`).join('; ')}` : ''}`)),
    row('Cost', ({ costUsd }) => costText(costUsd)),
    row('Time', ({ latencyMs }) => secondsText(latencyMs)),
  ]);
}

function totalsTable(cases: ReadonlyArray<CaseResult & { quick: FinishedArm; full: FinishedArm }>): string[] {
  const defects = cases.reduce((sum, c) => sum + c.defectCount, 0);
  const judged = cases.filter((c) => c.allDefectsKnown).length;
  const row = (label: string, value: (arms: FinishedArm[]) => string): [string, string, string] =>
    [label, value(cases.map((c) => c.quick)), value(cases.map((c) => c.full))];
  return table([
    row('Missed known defects', (arms) => `${arms.reduce((sum, arm) => sum + arm.missedDefects.length, 0)} of ${defects}`),
    row('False blockers', (arms) => (judged === 0 ? 'not known'
      : `${arms.reduce((sum, arm) => sum + (arm.falseBlockers?.length ?? 0), 0)}${judged < cases.length ? ` in the ${judged} cases with all defects known` : ''}`)),
    row('Cost', (arms) => costText(sumOrNull(arms.map((arm) => arm.costUsd)))),
    row('Time', (arms) => secondsText(arms.reduce((sum, arm) => sum + arm.latencyMs, 0))),
  ]);
}

/** The result as Markdown: totals over the cases both arms finished, then one table per case. */
export function renderComparison(result: ReviewRouteComparison): string {
  const finished = result.cases.filter((c): c is CaseResult & { quick: FinishedArm; full: FinishedArm } => c.quick.status === 'finished' && c.full.status === 'finished');
  const incomplete = result.cases.filter((c) => !finished.some((done) => done === c)).map((c) => c.id);
  return [
    ...(result.source === 'simulated' ? ['SIMULATED: canned answers, no model ran.', ''] : []),
    'Offline comparison on frozen changes. The reviewers had no tools and no repository. These numbers are not measurements of production reviews.',
    '',
    `Model: ${result.model ?? 'not known'}. Effort: ${result.effort ?? 'not set'}.`,
    '',
    `## Totals of the ${finished.length} of ${result.cases.length} cases that both arms finished`,
    '',
    ...(finished.length > 0 ? totalsTable(finished) : ['No case was finished by both arms.']),
    ...(incomplete.length > 0 ? ['', `Not in the totals, because an arm is incomplete: ${incomplete.join(', ')}.`] : []),
    ...result.cases.flatMap((c) => ['', `## ${c.id}`, '', ...caseTable(c)]),
    '',
  ].join('\n');
}
