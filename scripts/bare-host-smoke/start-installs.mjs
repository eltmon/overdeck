#!/usr/bin/env node
/**
 * PAN-8521: wait until the installs that a dashboard starts by itself have ended, so that
 * bare-host-smoke.sh measures an idle dashboard. No dependencies.
 *
 * As a program: `start-installs.mjs <url> <limit seconds>` prints `<state> <waitedMs>` and
 * exits 0. The state is `ended` (a failed job has ended too), `limit` (still at work), or
 * `no-report` (this build has no install report).
 */
import { fileURLToPath } from 'node:url';

const ASK_EVERY_MS = 1_000;
const REQUEST_LIMIT_MS = 2_000;

/** `ended`, `no-report`, or null to ask again. */
async function ask(url, fetchImpl) {
  const controller = new AbortController();
  // Not AbortSignal.timeout: fake timers do not reach it.
  const timer = setTimeout(() => controller.abort(), REQUEST_LIMIT_MS);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    // A build from before the report, such as 0.81.0, answers 400.
    if (response.status === 400 || response.status === 404) return 'no-report';
    if (response.status !== 200) return null;
    const report = await response.json().catch(() => null);
    if (controller.signal.aborted) return null;
    if (!report?.targets) return 'no-report';
    const busy = Object.values(report.targets).some(({ job }) => job.state === 'running' || job.state === 'waiting');
    return report.starting || busy ? null : 'ended';
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForStartInstalls({ url, limitMs, fetchImpl = fetch }) {
  const startedAt = Date.now();
  for (;;) {
    const state = await ask(url, fetchImpl);
    const waitedMs = Date.now() - startedAt;
    if (state) return { state, waitedMs };
    if (waitedMs >= limitMs) return { state: 'limit', waitedMs };
    await new Promise((resolve) => setTimeout(resolve, ASK_EVERY_MS));
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const [url, limitSecs] = process.argv.slice(2);
  const { state, waitedMs } = await waitForStartInstalls({ url, limitMs: Number(limitSecs) * 1_000 });
  console.log(`${state} ${waitedMs}`);
}
