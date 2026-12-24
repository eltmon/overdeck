// Measurement branch only, never merge (PAN-7210): the Home send, old form and current form of the test, in one job.
import { spawnSync } from 'node:child_process';

const shard = Number(/(\d)\/\d/.exec(process.argv.join(' '))?.[1] ?? 1);
const protocol = shard > 1; // The second job also keeps Playwright's protocol log of a hung try.
for (const form of ['old', 'current']) {
  const started = Date.now();
  const run = spawnSync('npx', ['playwright', 'test', 'tests/measure-home-open.spec.ts', '--repeat-each=300', '--reporter=./scripts/measure-reporter.mjs'], {
    encoding: 'utf8', maxBuffer: 1024 ** 3, timeout: 15 * 60_000,
    env: { ...process.env, MEASURE_FORM: form, ...(protocol ? { DEBUG: 'pw:protocol' } : {}) },
  });
  console.log(`MEASURE shard=${shard} form=${form} protocol=${protocol} seconds=${Math.round((Date.now() - started) / 1000)} status=${run.status} signal=${run.signal}`);
  console.log(run.stdout.slice(-400_000));
  if (run.error || !run.stdout) console.log(String(run.error), run.stderr?.slice(-3_000));
}
