#!/usr/bin/env node
// PAN-7199: name every CI job that grew over its time budget. Run daily by
// .github/workflows/ci-time-budget.yml. It takes each job's median duration
// over the last successful main runs, so one slow runner reports nothing, and
// keeps one open issue that lists the jobs over budget.
//
//   node scripts/ci/job-budget.mjs [--dry-run]
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO = process.env.GITHUB_REPOSITORY ?? 'eltmon/overdeck';
const RUNS = 8;
const TITLE = 'CI: jobs over their time budget';
const DEFAULT_BUDGET_S = 480;
/** `bare-host-linux` waits through 5 minutes of measuring windows that must not be shortened (PAN-5836). */
const BUDGET_S = { 'bare-host-linux': 540 };

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** `runs` is one list of Actions jobs per run. Returns every job's median seconds and budget, slowest first. */
export function jobTimes(runs) {
  const seconds = new Map();
  for (const job of runs.flat()) {
    if (job.conclusion !== 'success') continue;
    const duration = (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000;
    seconds.set(job.name, [...(seconds.get(job.name) ?? []), duration]);
  }
  return [...seconds]
    .map(([name, values]) => ({ name, seconds: Math.round(median(values)), budget: BUDGET_S[name] ?? DEFAULT_BUDGET_S }))
    .sort((a, b) => b.seconds - a.seconds);
}

export function table(rows) {
  return ['| Job | Median seconds | Budget |', '| --- | --- | --- |', ...rows.map((row) => `| ${row.name} | ${row.seconds} | ${row.budget} |`)].join('\n');
}

const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function main() {
  const { workflow_runs: runs } = JSON.parse(gh('api', `repos/${REPO}/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=${RUNS}`));
  if (runs.length === 0) throw new Error('no successful CI run on main');
  const times = jobTimes(runs.map((run) => JSON.parse(gh('api', `repos/${REPO}/actions/runs/${run.id}/jobs?per_page=100`)).jobs));
  const over = times.filter((row) => row.seconds > row.budget);
  const report = `Median job times of the last ${runs.length} successful CI runs on main.\n\n${table(times)}\n`;
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  for (const row of over) console.log(`::warning title=CI job over its budget::${row.name} takes ${row.seconds} s, its budget is ${row.budget} s`);
  if (over.length === 0 || process.argv.includes('--dry-run')) return;

  const body = `These CI jobs take longer than their budget (median of the last ${runs.length} successful runs on main). Split or speed up the job. Budgets are in \`scripts/ci/job-budget.mjs\`.\n\n${table(over)}\n`;
  const open = JSON.parse(gh('issue', 'list', '--repo', REPO, '--state', 'open', '--search', `in:title "${TITLE}"`, '--json', 'number,title'))
    .find((issue) => issue.title === TITLE);
  if (open) gh('issue', 'edit', String(open.number), '--repo', REPO, '--body', body);
  else gh('issue', 'create', '--repo', REPO, '--title', TITLE, '--body', body);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
