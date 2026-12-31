#!/usr/bin/env node
// PAN-8304: name each job that the check `test` needs and that its own time limit cut off, so that a
// cancelled part does not read like a failed test. The job `test` of ci.yml runs this file alone,
// without a checkout, so it uses Node built-ins only. It reads with `fetch`, because `gh` refuses a
// log with colour codes.
//
//   RESULTS='{"test-e2e-shard":{"result":"cancelled"}}' GH_TOKEN=... GITHUB_REPOSITORY=eltmon/overdeck \
//     GITHUB_RUN_ID=... GITHUB_RUN_ATTEMPT=1 node scripts/ci/cut-off-jobs.mjs
import { appendFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Only a job at its limit has this annotation; a job that a newer push cancelled has not. */
const LIMIT = /has exceeded the maximum execution time of (?:(\d+)h)?(?:(\d+)m)?/;
const LOG_TRIES = 4;
const LOG_WAIT_MS = 10_000;
const REQUEST_MS = 20_000;

/** The end of a sentence, from the log of a Playwright job; '' for a log without a test total. */
function counts(log) {
  const lines = log.split(/\r?\n/).map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, '').replace(/\u001b\[[0-9;]*m/g, ''));
  const total = lines.map((line) => /^Running (\d+) tests? using /.exec(line)).find(Boolean)?.[1];
  if (!total) return '';
  const marked = (mark) => lines.filter((line) => new RegExp(`^\\s*${mark} +\\d+ `).test(line)).length;
  const failed = marked('✘');
  const failures = failed === 0 ? 'no test had failed' : `${failed} ${failed === 1 ? 'test' : 'tests'} had failed`;
  return `, ${marked('✓')} of ${total} tests had passed, ${failures}`;
}

/** Prints one error for each cut-off job and adds it to the summary of the run. A refused request never throws. */
export async function reportCutOffJobs({ env, fetch, wait, print }) {
  const needed = Object.entries(JSON.parse(env.RESULTS)).filter(([, job]) => job.result === 'cancelled').map(([id]) => id);
  if (needed.length === 0) return;
  const api = `${env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}`;
  const get = async (path) => {
    const response = await fetch(`${api}/${path}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${env.GH_TOKEN}` },
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response;
  };
  const warn = (error) => print(`::warning::Could not read which job was cut off: ${error.message}`);
  // GitHub gives out the log of a job that has just ended only after a while.
  const readLog = async (id) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await (await get(`actions/jobs/${id}/logs`)).text();
      } catch (error) {
        if (attempt === LOG_TRIES) return '';
        await wait(LOG_WAIT_MS);
      }
    }
  };
  const sentence = async (job) => {
    try {
      const annotations = await (await get(`check-runs/${job.id}/annotations`)).json();
      const limit = annotations.map(({ message }) => LIMIT.exec(message)).find(Boolean);
      if (!limit) return null;
      const minutes = Number(limit[1] ?? 0) * 60 + Number(limit[2] ?? 0);
      return `${job.name}: cut off after ${minutes} minutes${counts(await readLog(job.id))}`;
    } catch (error) {
      warn(error);
      return null;
    }
  };

  let jobs;
  try {
    const run = await get(`actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}/jobs?per_page=100`);
    ({ jobs } = await run.json());
  } catch (error) {
    warn(error);
    return;
  }
  const cancelled = jobs.filter((job) => job.conclusion === 'cancelled' && needed.some((id) => job.name === id || job.name.startsWith(`${id} (`)));
  for (const text of (await Promise.all(cancelled.map(sentence))).filter(Boolean)) {
    print(`::error title=Cut off by its time limit::${text}`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await reportCutOffJobs({ env: process.env, fetch, wait, print: console.log });
}
