// PAN-7867: runs quick and full review on the same frozen diffs and compares them.
//   OVERDECK_EVAL_MODEL=<id> npx tsx evals/compare-review-routes.ts [--mined]
// `--mined` adds the cases of evals/fixtures/review-recall. See evals/README.md.
// Not an *.eval.ts suite: `npm run eval` must not pay for it on every run.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveEvalModelConfig } from './lib/eval-model.js';
import { loadFixtureDir } from './lib/fixtures.js';
import { runPromptScenario } from './lib/prompt-harness.js';
import { parseReviewRecallCase } from './lib/review-recall-scorer.js';
import {
  caseFromRecall,
  compareReviewRoutes,
  MODEL_CALLS_PER_CASE,
  parseReviewRouteCase,
  renderComparison,
} from './lib/review-route-comparison.js';

const unknown = process.argv.slice(2).filter((arg) => arg !== '--mined');
if (unknown.length > 0) throw new Error(`Unknown argument ${unknown.join(' ')}. The only one is --mined.`);

const cases = [
  ...loadFixtureDir('evals/fixtures/review-routes').map(({ data }) => parseReviewRouteCase(data)),
  ...(process.argv.includes('--mined') ? loadFixtureDir('evals/fixtures/review-recall').map(({ data }) => caseFromRecall(parseReviewRecallCase(data))) : []),
];
// Fails here, before the first call, when no model is set.
const { model } = resolveEvalModelConfig(process.env, {});
console.log(`${cases.length} cases, at most ${cases.length * MODEL_CALLS_PER_CASE} model calls with ${model}.\n`);

const result = await compareReviewRoutes(cases, { source: 'offline-model-run', run: runPromptScenario });
console.log(renderComparison(result));

const at = new Date().toISOString();
const folder = path.join(path.dirname(fileURLToPath(import.meta.url)), 'results', 'review-routes');
mkdirSync(folder, { recursive: true });
const file = path.join(folder, `${at.replaceAll(':', '-')}.json`);
writeFileSync(file, `${JSON.stringify({ at, ...result }, null, 2)}\n`);
console.log(`Result file: ${file}`);
