// Measurement branch only, never merge (PAN-7210): the current form of the Home send, 300 tries in each of two jobs.
import { spawnSync } from 'node:child_process';

const run = spawnSync('npx', ['playwright', 'test', 'tests/measure-home-open.spec.ts', '--repeat-each=300', '--reporter=./scripts/measure-reporter.mjs'], {
  stdio: 'inherit', timeout: 32 * 60_000, env: { ...process.env, MEASURE_FORM: 'current' },
});
console.log(`MEASURE form=current status=${run.status} signal=${run.signal}`);
process.exitCode = run.status ?? 1;
