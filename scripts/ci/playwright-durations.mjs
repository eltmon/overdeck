#!/usr/bin/env node
// PAN-7199: refresh src/dashboard/frontend/scripts/playwright-ci-durations.json, which balances the
// `test-e2e-shard` CI jobs. It holds each spec's median seconds over the given job logs.
//
//   gh api --allow-escape-sequences repos/eltmon/overdeck/actions/jobs/<job-id>/logs > <log>
//   node scripts/ci/playwright-durations.mjs <log>...
//
// Give logs of several green runs. A spec that is in no log is left out and gets the mean weight.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const OUT = fileURLToPath(new URL('../../src/dashboard/frontend/scripts/playwright-ci-durations.json', import.meta.url));
const SECONDS = { ms: 0.001, s: 1, m: 60 };
const RESULT = /✓ +\d+ (tests\/\S+?\.spec\.ts):\d+:\d+ › .*\(([\d.]+)(ms|s|m)\)\s*$/;

const samples = new Map();
for (const path of process.argv.slice(2)) {
  const totals = new Map();
  for (const line of readFileSync(path, 'utf8').replace(/\u001b\[[0-9;]*m/g, '').split('\n')) {
    const match = RESULT.exec(line);
    if (match) totals.set(match[1], (totals.get(match[1]) ?? 0) + Number(match[2]) * SECONDS[match[3]]);
  }
  for (const [spec, seconds] of totals) samples.set(spec, [...(samples.get(spec) ?? []), seconds]);
}
if (samples.size === 0) {
  console.error('usage: playwright-durations.mjs <test-e2e-shard job log>... (no Playwright results found)');
  process.exit(1);
}
const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const durations = Object.fromEntries(
  [...samples].sort(([a], [b]) => (a < b ? -1 : 1)).map(([spec, values]) => [spec, Math.round(median(values) * 10) / 10]),
);
writeFileSync(OUT, `${JSON.stringify(durations, null, 2)}\n`);
console.log(`${Object.keys(durations).length} specs written to ${OUT}`);
