/** PAN-7867: quick and full review on the same frozen diffs, with canned answers. No model runs. */
import { describe, expect, it, vi } from 'vitest';

const forbidden = vi.hoisted(() => (name: string) => () => { throw new Error(`${name} must not be called`); });
// NFR-3: the comparison starts no process and writes no file.
vi.mock('node:child_process', async (importOriginal) => Object.fromEntries(
  Object.entries(await importOriginal<object>()).map(([name, value]) => [name, typeof value === 'function' ? forbidden(name) : value]),
));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const writes = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'writeFile', 'createWriteStream', 'rmSync'];
  return { ...actual, ...Object.fromEntries(writes.map((name) => [name, forbidden(name)])) };
});

import { loadFixtureDir } from '../../../../evals/lib/fixtures.js';
import type { PromptScenarioResult, RunPromptScenarioOptions } from '../../../../evals/lib/prompt-harness.js';
import { parseReviewRecallCase } from '../../../../evals/lib/review-recall-scorer.js';
import {
  buildArmPrompts,
  caseFromRecall,
  COMPARISON_LANES,
  compareReviewRoutes,
  parseFinalReport,
  parseReviewRouteCase,
  renderComparison,
  type ComparisonLane,
  type ReviewRouteCase,
} from '../../../../evals/lib/review-route-comparison.js';

const fixtures = loadFixtureDir('evals/fixtures/review-routes').map(({ data }) => parseReviewRouteCase(data));
const mined = loadFixtureDir('evals/fixtures/review-recall').map(({ data }) => parseReviewRecallCase(data));
const lostEvent = fixtures.find((c) => c.id === 'lost-second-event')!;

const report = (...findings: string[]): string =>
  `# Review — HOOK-41\n## Verdict: x\n## Blocking Findings\n${findings.join('\n') || 'None'}\n## Non-blocking Findings\n### [performance] A slow loop — \`src/other.ts:3\`\nAdvice.\n## Coverage\nAll.\n`;
const FOUND = '### [correctness] A second event of the same issue is dropped — `src/webhooks/intake.ts:11`\n- Severity: !\n- Evidence: the key is `event.issueId`, not `deliveryId`.';
const FALSE_ALARM = '### [security] The signature is not checked — `src/webhooks/event-store.ts:3`\n- Severity: !';

type Call = 'combined' | 'synthesis' | ComparisonLane;
interface Canned { text?: string; costUsd?: number | null; durationMs?: number; stopReason?: string; error?: Error }

function callOf({ system, user }: RunPromptScenarioOptions): Call {
  const lane = COMPARISON_LANES.find((name) => user!.startsWith(`You are the ${name} reviewer`));
  if (lane) {
    expect(system).toContain(`You are the ${lane} reviewer`);
    return lane;
  }
  expect(system).toContain('name: review\n');
  return user!.startsWith('You write the synthesis') ? 'synthesis' : 'combined';
}

async function compare(cases: ReviewRouteCase[], answers: Partial<Record<Call, Canned>>) {
  const prompts: Array<{ call: Call; user: string }> = [];
  const result = await compareReviewRoutes(cases, {
    source: 'simulated',
    run: async (options): Promise<PromptScenarioResult> => {
      const call = callOf(options);
      prompts.push({ call, user: options.user! });
      const canned = answers[call] ?? {};
      if (canned.error) throw canned.error;
      return {
        text: canned.text ?? report(),
        run: { model: 'canned', effort: 'high', costUsd: canned.costUsd === undefined ? 0.1 : canned.costUsd, durationMs: canned.durationMs ?? 1000, stopReason: canned.stopReason ?? 'end_turn' } as PromptScenarioResult['run'],
      };
    },
  });
  return { result, prompts, text: renderComparison(result) };
}

describe('parseFinalReport', () => {
  it('reads the blocking findings of the report contract, and no others', () => {
    expect(parseFinalReport(report(FOUND, FALSE_ALARM))).toMatchObject([
      { title: 'A second event of the same issue is dropped', file: 'src/webhooks/intake.ts', line: 11, blocking: true },
      { title: 'The signature is not checked', file: 'src/webhooks/event-store.ts', line: 3, blocking: true },
    ]);
  });

  it.each(['None', 'None.', '- None', '_None_', ''])('reads %j as no blocking finding', (text) => {
    expect(parseFinalReport(`## Blocking Findings\n${text}\n## Coverage\n`)).toEqual([]);
  });

  it.each([
    ['no section', '# Review\nLooks good.'],
    ['text without a finding', '## Blocking Findings\nThe second event is dropped.\n'],
    ['a heading that is no finding', `## Blocking Findings\n${FOUND}\n### The second event is dropped\n`],
  ])('cannot read %s', (_what, text) => {
    expect(parseFinalReport(text)).toBeNull();
  });
});

describe('compareReviewRoutes', () => {
  it('shows the defect that only one arm reports as missed by the other, with cost and time of both', async () => {
    const { result, text } = await compare([lostEvent], {
      security: { durationMs: 9000 }, combined: { durationMs: 40_000, costUsd: 0.5 }, synthesis: { text: report(FOUND), durationMs: 61_000 },
    });
    expect(result.cases[0]).toMatchObject({
      quick: { status: 'finished', missedDefects: ['second-event-dropped'], falseBlockers: [], costUsd: 0.5, latencyMs: 40_000 },
      // The lanes run at the same time, so the slowest one counts.
      full: { status: 'finished', missedDefects: [], falseBlockers: [], latencyMs: 70_000 },
    });
    expect(text).toContain('| Missed known defects | 1 of 1: second-event-dropped | 0 of 1 |');
    expect(text).toContain('| Cost | $0.50 | $0.50 |');
    expect(text).toContain('| Time | 40 s | 1 min 10 s |');
  });

  it('scores the same final report the same in both arms', async () => {
    for (const final of [report(), report(FOUND), report(FOUND, FALSE_ALARM), 'nothing to read']) {
      const { quick, full } = (await compare([lostEvent], { combined: { text: final }, synthesis: { text: final } })).result.cases[0]!;
      const { missedDefects, falseBlockers, status } = full as { missedDefects?: string[]; falseBlockers?: unknown[]; status: string };
      expect(quick).toMatchObject({ status, ...(missedDefects ? { missedDefects, falseBlockers } : {}) });
    }
  });

  it('counts a blocker that matches no known defect as false only where all defects are known', async () => {
    const answers = { combined: { text: report(FALSE_ALARM) } };
    const known = await compare([lostEvent], answers);
    expect(known.result.cases[0]!.quick).toMatchObject({ falseBlockers: [{ title: 'The signature is not checked', file: 'src/webhooks/event-store.ts', line: 3 }] });
    expect(known.text).toContain('| False blockers | 1: The signature is not checked (src/webhooks/event-store.ts:3) | 0 |');

    const open = await compare([caseFromRecall(mined[0]!)], answers);
    expect(open.result.cases[0]!.quick).toMatchObject({ falseBlockers: null });
    expect(open.text.match(/\| False blockers \| not known \| not known \|/g)).toHaveLength(2);
  });

  it('never counts an advisory note', async () => {
    // `report()` always holds one under Non-blocking Findings.
    const { result } = await compare([fixtures.find((c) => c.id === 'clean-change')!], {});
    expect(result.cases[0]).toMatchObject({ quick: { missedDefects: [], falseBlockers: [] }, full: { missedDefects: [], falseBlockers: [] } });
  });

  it.each<[string, Partial<Record<Call, Canned>>, string]>([
    ['a failed lane', { performance: { error: new Error('401 for key SECRET-KEY') } }, 'incomplete: call failed (performance)'],
    ['an empty lane', { security: { text: ' \n' } }, 'incomplete: empty report (security)'],
    ['a cut-off lane', { correctness: { stopReason: 'max_tokens' } }, 'incomplete: cut off (correctness)'],
    ['a cut-off synthesis', { synthesis: { stopReason: 'max_output_tokens' } }, 'incomplete: cut off (synthesis)'],
    ['an unreadable quick report', { combined: { text: 'Looks good.' } }, 'incomplete: unreadable report (combined)'],
  ])('leaves a case with %s out of both totals', async (_what, answers, reason) => {
    const { text, result } = await compare([lostEvent], answers);
    expect(text).toContain(reason);
    expect(text).toContain('Totals of the 0 of 1 cases');
    expect(text).toContain('Not in the totals, because an arm is incomplete: lost-second-event.');
    expect(JSON.stringify(result) + text).not.toContain('SECRET-KEY');
  });

  it('does not write the synthesis when a lane did not finish', async () => {
    const { prompts } = await compare([lostEvent], { security: { error: new Error('x') } });
    expect(prompts.map(({ call }) => call).sort()).toEqual(['combined', ...COMPARISON_LANES].sort());
  });

  it('keeps an unknown cost unknown in the totals', async () => {
    const { text } = await compare(fixtures, { requirements: { costUsd: null } });
    const totals = text.slice(0, text.indexOf('## blocking-call'));
    expect(totals).toContain('| Cost | $0.40 | not known |');
    expect(totals).toContain(`Totals of the ${fixtures.length} of ${fixtures.length} cases`);
  });

  it('says that canned answers are simulated, and that no number measures production reviews', async () => {
    const { text, result } = await compare([lostEvent], {});
    expect(text.startsWith('SIMULATED: canned answers, no model ran.')).toBe(true);
    expect(text).toContain('These numbers are not measurements of production reviews.');
    const offline = renderComparison({ ...result, source: 'offline-model-run' });
    expect(offline.startsWith('Offline comparison on frozen changes.')).toBe(true);
    expect(offline).not.toContain('SIMULATED');
  });

  it('completes every case without a process, a file or the network', async () => {
    vi.stubGlobal('fetch', forbidden('fetch'));
    try {
      const { result } = await compare([...fixtures, ...mined.map(caseFromRecall)], {});
      expect(result.cases).toHaveLength(fixtures.length + mined.length);
      expect(result.cases.every((c) => c.quick.status === 'finished' && c.full.status === 'finished')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('buildArmPrompts', () => {
  it('gives both arms the same diff and nothing of the answer', () => {
    const cases = [...fixtures.map((c) => ({ c, secrets: [] as string[] })), ...mined.map((m) => ({ c: caseFromRecall(m), secrets: [m.provenance.commentUrl, m.provenance.reviewedSha, m.provenance.mergeBase] }))];
    for (const { c, secrets } of cases) {
      const prompts = buildArmPrompts(c);
      const reports = Object.fromEntries(COMPARISON_LANES.map((lane) => [lane, `report of ${lane}`])) as Record<ComparisonLane, string>;
      const users = [prompts.quick, ...COMPARISON_LANES.map((lane) => prompts.lanes[lane]), prompts.synthesis(reports)].map(({ user }) => user!);
      for (const user of users) {
        expect(user).toContain(`\`\`\`diff\n${c.diff}\n\`\`\``);
        expect(user).toContain('you have no tools and no output file');
        const beside = user.replace(c.diff, '');
        for (const secret of [c.id, ...secrets, ...c.defects.flatMap((d) => [d.id, d.title, d.keywords.join(', '), JSON.stringify(d.keywords)])]) expect(beside, `${c.id}: ${secret}`).not.toContain(secret);
      }
      for (const lane of COMPARISON_LANES) expect(users.at(-1)).toContain(`<report lane="${lane}">\nreport of ${lane}\n</report>`);
    }
  });
});

describe('the cases', () => {
  /** The new-file line numbers each file of a diff shows. */
  function shownLines(diff: string): Map<string, Set<number>> {
    const files = new Map<string, Set<number>>();
    let lines = new Set<number>();
    let next = 0;
    for (const line of diff.split('\n')) {
      if (line.startsWith('+++ b/')) files.set(line.slice(6), (lines = new Set()));
      const hunk = /^@@ -\S+ \+(\d+)/.exec(line);
      if (hunk) next = Number(hunk[1]);
      else if (/^[+ ]/.test(line) && !line.startsWith('+++')) lines.add(next++);
    }
    return files;
  }

  it('are four invented changes, one with a lost second event and one without a defect', () => {
    expect(fixtures.map((c) => [c.id, c.defects.length, c.allDefectsKnown])).toEqual([
      ['blocking-call-in-request', 1, true], ['clean-change', 0, true], ['lost-second-event', 1, true], ['shell-injection', 1, true],
    ]);
  });

  it('show the file and the lines of every known defect in their diff', () => {
    for (const c of fixtures) {
      const shown = shownLines(c.diff);
      for (const defect of c.defects) for (const line of defect.lines) expect(shown.get(defect.file)?.has(line), `${c.id} ${defect.file}:${line}`).toBe(true);
    }
  });

  it.each<[string, object]>([
    ['id', { id: '' }],
    ['issue', { issue: { id: 'X-1', title: 'x' } }],
    ['diff', { diff: ' ' }],
    ['allDefectsKnown', { allDefectsKnown: undefined }],
    ['defects', { defects: undefined }],
    ['defect needs', { defects: [{ ...lostEvent.defects[0], keywords: [] }] }],
    ['defect ids', { defects: [lostEvent.defects[0], lostEvent.defects[0]] }],
  ])('are rejected without a valid %s', (message, change) => {
    expect(() => parseReviewRouteCase({ ...lostEvent, ...change })).toThrow(message);
  });
});
