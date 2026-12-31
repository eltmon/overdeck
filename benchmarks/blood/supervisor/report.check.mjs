import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { PROFILES } from './explore.mjs';
import { MAX_EVIDENCE_BYTES, readFiles, renderTables, reportErrors, stablePart, SUBJECT_FILES, withTables } from './report.mjs';
import { REPO_ROOT } from './run.mjs';

const files = await readFiles();

/** The errors after one change to a copy of the committed files. */
function after(change) {
  const changed = structuredClone(files);
  change(changed);
  return reportErrors(changed).join('\n');
}
const walkOf = (results, wanted) => results.walks.find((walk) => walk.conclusion === wanted);

test('the committed files and the document agree, without the gate and without a compiler', async () => {
  assert.deepEqual(reportErrors(files), []);
  const { OVERDECK_GATE_ADMITTED: _admitted, ...env } = process.env;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'benchmarks/blood/supervisor/run.mjs', 'verify'], { cwd: REPO_ROOT, env });
  assert.equal(JSON.parse(stdout).verified, true);
});

test('changed counts are rejected', () => {
  assert.match(after(({ results }) => { results.counts.classes.confirmed -= 1; }), /counts does not follow/);
  assert.match(after(({ results }) => { results.rules[0].traces += 1; }), /rules does not follow/);
  assert.match(after(({ results }) => { results.matrix[2].testsWithBothEnds = 1; }), /matrix does not follow/);
  assert.match(after(({ results }) => { results.decision.advisoryRules.pop(); }), /decision does not follow/);
  assert.match(after(({ evidence }) => { evidence.witnesses.counts.samples += 1; }), /counts are not those of the rows/);
});

test('a missing limit, walk, repetition, sample, control or scenario is rejected', () => {
  assert.match(after(({ results }) => { delete results.limits; }), /the limits are missing/);
  assert.match(after(({ results }) => { results.walks.pop(); }), /not the planned ones/);
  assert.match(after(({ results }) => { results.walks[0].wallMs.pop(); }), /lacks wallMs of a repetition/);
  assert.match(after(({ results }) => { delete results.budgetProbe; }), /tiny budget is missing/);
  assert.match(after(({ evidence }) => { evidence.witnesses.samples.pop(); }), /9 samples of the profile/);
  assert.match(after(({ evidence }) => { evidence.witnesses.controls.pop(); }), /the control reservation-kept is missing/);
  assert.match(after(({ evidence }) => { evidence.scenarios.pop(); }), /has no scenario/);
  assert.match(after((changed) => { changed.document = changed.document.replace('- **No clock.**', '- '); }), /the document lacks "- \*\*No clock\.\*\*"/);
  assert.match(after((changed) => { changed.document = changed.document.replaceAll('run.mjs replay\n', '\n'); }), /the document lacks "run\.mjs replay"/);
});

test('an unfinished walk may not claim a result', () => {
  for (const change of [{ end: 'max-states' }, { end: 'deadline' }, { end: 'memory' }, { verdict: 'unknown' }, { verdict: null }]) {
    assert.match(after(({ results }) => { Object.assign(walkOf(results, 'holds-within-bounds'), change); }), /claims holds-within-bounds, but its walk is inconclusive/, JSON.stringify(change));
    assert.match(after(({ results }) => { Object.assign(walkOf(results, 'violated'), change); }), /claims violated, but its walk is inconclusive/, JSON.stringify(change));
  }
  assert.match(after(({ results }) => { results.budgetProbe.conclusion = 'holds-within-bounds'; }), /claims a result/);
});

test('pairs may be left out only after an unfinished walk with one fault, and must be left out then', () => {
  const pairs = PROFILES.filter(({ faults }) => faults.length > 1).map(({ name }) => ({ profile: name, reason: 'x' }));
  assert.match(after(({ results }) => { results.skipped = pairs; }), /skipped profiles do not follow/);
  assert.match(after(({ results }) => { Object.assign(results.walks[0], { conclusion: 'inconclusive', end: 'max-states' }); }), /skipped profiles do not follow/);
});

test('a violated walk without a trace, and a trace without a violated walk, are rejected', () => {
  assert.match(after(({ evidence }) => { evidence.witnesses.violations = evidence.witnesses.violations.filter(({ rule }) => rule !== 'duplicate-in-attempt'); }), /stale-screen\/duplicate-in-attempt is violated and has 0 traces/);
  assert.match(after(({ results }) => { Object.assign(walkOf(results, 'violated'), { conclusion: 'holds-within-bounds', verdict: 'proved', end: 'exhausted' }); }), /is holds-within-bounds and has [1-9]\d* traces/);
});

test('tables that differ from the results are rejected', () => {
  assert.match(after((changed) => { changed.document = changed.document.replace('| Planted defects seen | 3 of 3 |', '| Planted defects seen | 4 of 4 |'); }), /tables in the document differ/);
  assert.match(after(({ results }) => { results.costs.exploreMs += 1000; }), /tables in the document differ/);
  assert.throws(() => withTables('no place', renderTables(files.results, files.evidence)), /no place for the generated tables/);
});

test('the evidence names its revision, code, model and toolchain, holds no machine path, and stays small', () => {
  assert.match(after(({ results }) => { delete results.run.head; }), /the revision is missing/);
  assert.match(after(({ results }) => { delete results.subjects[SUBJECT_FILES[0]]; }), /hashes of the subject files/);
  assert.match(after((changed) => { changed.modelSources['model.blood'] = '0'; }), /another model/);
  assert.match(after(({ results }) => { results.toolchain.archiveSha256 = '0'; }), /toolchain is missing/);
  assert.match(after(({ results }) => { results.toolchain.tests = '/home/someone/model'; }), /path of a machine/);
  assert.match(after((changed) => { changed.bytes = MAX_EVIDENCE_BYTES + 1; }), /bytes together/);
  assert.ok(files.bytes <= MAX_EVIDENCE_BYTES);
});

test('a fresh run is compared without its times, memory and revision, but with its counts', () => {
  const fresh = structuredClone(files.results);
  fresh.run.head = '0';
  fresh.costs.replayMs += 5;
  fresh.toolchain.buildMs += 5;
  fresh.walks[0].wallMs = [1, 2, 3];
  assert.deepEqual(stablePart(fresh), stablePart(files.results));
  fresh.walks[0].states += 1;
  assert.notDeepEqual(stablePart(fresh), stablePart(files.results));
});
