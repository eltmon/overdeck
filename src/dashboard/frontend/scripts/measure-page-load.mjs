// Measurement branch only, never merge: the God View page load per read-gate rule (PAN-7164).
import { spawnSync } from 'node:child_process';
const shard = Number((process.argv.find((arg) => /^\d\/4$/.test(arg)) ?? '1/4')[0]);
const arm = ['off', 'old', 'new', 'new'][shard - 1];
for (const spec of ['tests/pan-4523-river-bands.spec.ts', 'tests/measure-first-load.spec.ts']) {
  const run = spawnSync('npx', ['playwright', 'test', spec, '--repeat-each=12', '--workers=2', '--reporter=line'],
    { encoding: 'utf8', env: { ...process.env, MEASURE_ARM: arm }, maxBuffer: 256 * 1024 * 1024 });
  const lines = `${run.stdout}\n${run.stderr}`.split('\n');
  for (const line of lines.filter((l) => /MEASURE(-LOAD)? /.test(l) || /^\s+\d+ (passed|failed)/.test(l))) console.log(line);
  console.log(`ARM ${arm} ${spec} exit=${run.status}`);
}
