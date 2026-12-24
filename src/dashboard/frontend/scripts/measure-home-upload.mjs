// Measurement branch only, never merge: the Home upload test 100 times per arm (PAN-7164).
import { spawnSync } from 'node:child_process';
for (const [arm, env] of [
  ['gate-on', { MEASURE_GATE: 'on' }],
  ['gate-off', { MEASURE_GATE: 'off' }],
  ['gate-on-settled', { MEASURE_GATE: 'on', MEASURE_SETTLE: 'yes' }],
]) {
  const run = spawnSync('npx', ['playwright', 'test', 'tests/pan-7160-attachment-upload.spec.ts', '-g', 'Home:', '--repeat-each=100', '--reporter=line'],
    { encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 256 * 1024 * 1024, timeout: 6 * 60_000 });
  const out = `${run.stdout}\n${run.stderr}`;
  const lines = out.split('\n');
  console.log(`MEASURE ${arm} exit=${run.status} ${lines.filter((line) => /^\s+\d+ (passed|failed|flaky|did not run|interrupted)/.test(line)).join(' ')}`);
  for (const line of lines.filter((l) => l.includes('MEASURE-HUNG')).slice(0, 8)) console.log(arm, line);
  if (run.status !== 0) console.log(lines.filter((l) => /Error:|Expected|Received/.test(l)).slice(0, 12).join('\n'));
}
