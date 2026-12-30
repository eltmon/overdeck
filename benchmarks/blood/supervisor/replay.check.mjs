import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { parseArgs, readJson, REPO_ROOT, replayReport, savedJobs } from './run.mjs';

const exec = promisify(execFile);
const jobs = await savedJobs();
const rows = () => jobs.map(({ trace, defect, saved }) => ({ id: trace.id, defect, steps: trace.actions.length, ...structuredClone(saved), divergence: null }));

test('every scenario is a saved job', async () => {
  const ids = jobs.map(({ trace }) => trace.id);
  for (const { id } of await readJson('scenarios.json')) assert.ok(ids.includes(id), id);
});

test('equal rows match, and a row that breaks a rule is a reproduced violation, never a pass', () => {
  const { lines, differing } = replayReport(jobs, rows());
  assert.deepEqual(differing, []);
  assert.equal(lines.length, jobs.length);
  for (const [index, { saved }] of jobs.entries()) {
    assert.match(lines[index], saved.rules.length > 0 ? /reproduces a known violation \(/ : /matches the saved trace$/);
    assert.doesNotMatch(lines[index], /pass/i);
  }
});

test('each kind of difference is named with its trace', () => {
  const cases = {
    'other events': (list) => { list[0].events.pop(); },
    'other post': (list) => { list[0].post.menu = true; },
    'other probe': (list) => { list[0].probe = 'unanswered'; },
    'other rules': (list) => { list[0].rules = ['false-success']; },
    'step 2 wants A token, but the real code offers nothing': (list) => { list[0].divergence = { seq: 2, wanted: 'A token', offered: [] }; },
  };
  for (const [message, change] of Object.entries(cases)) {
    const list = rows();
    change(list);
    assert.deepEqual(replayReport(jobs, list).differing, [`${jobs[0].trace.id}: ${message}`]);
  }
  assert.match(replayReport(jobs, rows().slice(0, -1)).differing.join('\n'), /the row is missing[\s\S]*rows for/);
});

test('unknown modes and options are named, and a run outside the gate prints the whole command', async () => {
  assert.throws(() => parseArgs(['launch']), /Unknown mode "launch"/);
  assert.throws(() => parseArgs(['toString']), /Unknown mode/);
  assert.throws(() => parseArgs(['replay', '--live', 'yes']), /Unknown or incomplete option "--live"/);
  const { OVERDECK_GATE_ADMITTED: _admitted, ...env } = process.env;
  await assert.rejects(exec(process.execPath, ['--import', 'tsx', 'benchmarks/blood/supervisor/run.mjs', 'replay'], { cwd: REPO_ROOT, env }), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /node scripts\/gate-admitted\.mjs chain:blood-delivery -- node --import tsx benchmarks\/blood\/supervisor\/run\.mjs replay/);
    return true;
  });
});
