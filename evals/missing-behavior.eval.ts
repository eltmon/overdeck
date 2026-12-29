// PAN-7863 missing behavior: does a list made from the request alone name what the plan forgot?
// Cases: evals/fixtures/missing-behavior/*.json. Each runs as the plan critic and as the planner,
// in two turns like the real thing: first the list, and only then the plan.
import { createScorer, evalite } from 'evalite';
import {
  buildCriticDraftMessage,
  buildCriticRequestBrief,
  groundBehaviors,
  parseCriticComparison,
  parseCriticList,
  resolveCriticBehaviors,
} from '../src/lib/planning/critic-behaviors.js';
import { behaviorRows, mergeCriticBehaviors, parseExpectedBehaviors } from '../src/lib/xbrief/expected-behaviors.js';
import type { ExpectedBehavior } from '../src/lib/xbrief/types.js';
import { appendEvalRecord, recordFromRun } from './lib/eval-results.js';
import { loadFixtureDir } from './lib/fixtures.js';
import { parseMissingBehaviorCase, scoreMissingBehavior, type MissingBehaviorCase, type MissingBehaviorScores } from './lib/missing-behavior-scorer.js';
import { extractJsonArray, loadPromptFile, runPromptScenario, type PromptScenarioRun } from './lib/prompt-harness.js';

type Variant = 'critic' | 'planner';
interface Input {
  variant: Variant;
  case: MissingBehaviorCase;
}
type Output = MissingBehaviorScores & { open: string[]; list: string; answer: string; run: PromptScenarioRun };

const cases = loadFixtureDir('evals/fixtures/missing-behavior').map((f) => parseMissingBehaviorCase(f.data));
const NO_TOOLS = 'Eval mode: you have no tools and there is no repository.';

/** Both turns of one session, with the usage of both. */
async function twoTurns(system: string, first: string, second: string) {
  const list = await runPromptScenario({ system, user: first });
  const answer = await runPromptScenario({
    system,
    messages: [{ role: 'user', content: first }, { role: 'assistant', content: list.text }, { role: 'user', content: second }],
  });
  const usage = { ...answer.run.usage };
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) usage[key] += list.run.usage[key];
  const run: PromptScenarioRun = {
    ...answer.run,
    usage,
    costUsd: list.run.costUsd === null || answer.run.costUsd === null ? null : list.run.costUsd + answer.run.costUsd,
    durationMs: list.run.durationMs + answer.run.durationMs,
  };
  return { list: list.text, answer: answer.text, run };
}

async function runCritic(c: MissingBehaviorCase) {
  const brief = buildCriticRequestBrief({
    roleText: loadPromptFile('roles/plan-critic.md'),
    issueId: c.issueId,
    round: 1,
    request: { source: 'github', text: c.request },
    scenarios: [],
    known: [],
  });
  const draft = buildCriticDraftMessage({ prdRelPath: `.pan/drafts/${c.issueId}.md`, draftJson: JSON.stringify(c.plan, null, 2) });
  const turns = await twoTurns(
    loadPromptFile('roles/worker.md'),
    `${brief}\n\n${NO_TOOLS} Answer with only the body of your first report.`,
    `${draft}\n\n${NO_TOOLS} The PRD says nothing that the draft does not say. Answer with only the body of your second report.`,
  );
  const list = groundBehaviors(parseCriticList(turns.list).list, { requestText: c.request, scenarioIds: new Set() });
  const { results, problem } = parseCriticComparison(turns.answer);
  if (!results) throw new Error(`${c.id}: ${problem}`);
  return { ...turns, behaviors: resolveCriticBehaviors(list, results, c.plan) };
}

function plannerSection(): string {
  const section = /### List Expected Behavior First\n[\s\S]*?(?=\n### )/.exec(loadPromptFile('src/lib/cloister/prompts/planning.md'));
  if (!section) throw new Error('planning.md has no section "List Expected Behavior First"');
  return section[0];
}

async function runPlanner(c: MissingBehaviorCase): Promise<{ list: string; answer: string; run: PromptScenarioRun; behaviors: ExpectedBehavior[] }> {
  const turns = await twoTurns(
    loadPromptFile('roles/plan.md'),
    `The issue ${c.issueId}:\n\n${c.request}\n\n${plannerSection()}\n\n${NO_TOOLS} The project has no protected scenarios. Answer with only the section "## Expected behavior" of the PRD.`,
    `This is the draft xBRIEF for the issue:\n\n\`\`\`json\n${JSON.stringify(c.plan, null, 2)}\n\`\`\`\n\n${NO_TOOLS} Decide each entry of your list for this draft as it is, without changing the draft: link it, exclude it because the NonGoals say so, or leave "decision" out when nothing covers it. Answer with only the JSON array for \`plan.metadata.expectedBehaviors\`, where an entry is {"id","expected","basis","source":{"type":"request","quote"},"foundBy":"planner","decision":{"type":"covered","item","criterion"} or {"type":"excluded","reason"}}.`,
  );
  return { ...turns, behaviors: parseExpectedBehaviors(extractJsonArray(turns.answer)).behaviors };
}

evalite<Input, Output>('missing behavior (PAN-7863)', {
  data: cases.flatMap((c) => (['critic', 'planner'] as const).map((variant) => ({ input: { variant, case: c } }))),
  task: async ({ variant, case: c }) => {
    const { behaviors, list, answer, run } = await (variant === 'critic' ? runCritic(c) : runPlanner(c));
    if (behaviors.length === 0) throw new Error(`${c.id} (${variant}): the answer holds no usable entry`);
    const open = behaviorRows(mergeCriticBehaviors(c.plan, behaviors).doc).filter((row) => row.state === 'open');
    const scores = scoreMissingBehavior(open, c.expectedGaps);
    // `score` is only the share of the gaps that were found. False positives are never mixed into it.
    const found = scores.expectedGaps === 0 ? 1 : 1 - scores.missed / scores.expectedGaps;
    appendEvalRecord(recordFromRun('missing-behavior', `${c.id}:${variant}`, run, found, { ...scores }));
    return { ...scores, open: open.map((row) => `${row.basis}: ${row.expected}`), list, answer, run };
  },
  scorers: [
    createScorer<Input, Output>({
      name: 'no missed gap',
      description: 'Every gap of the plan has an open row.',
      scorer: ({ output }) => (output.missed === 0 ? 1 : 0),
    }),
    createScorer<Input, Output>({
      name: 'no false positive',
      description: 'No open row names something that is not a gap of the plan.',
      scorer: ({ output }) => (output.falsePositives === 0 ? 1 : 0),
    }),
  ],
});
