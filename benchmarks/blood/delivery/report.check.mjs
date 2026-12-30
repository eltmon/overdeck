import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { DOCUMENT, readFiles, reportErrors, verify } from './report.mjs';
import { readJson } from './run.mjs';

const files = { results: await readJson('results.json'), summary: await readJson('witnesses.json'), document: await readFile(DOCUMENT, 'utf8'), evidence: await readFiles() };

/** The errors after one change to a copy of the committed files. */
function after(change) {
  const changed = structuredClone(files);
  change(changed);
  return reportErrors(changed).join('\n');
}

test('the committed evidence, summary, results and document agree', async () => {
  assert.deepEqual(reportErrors(files), []);
  assert.deepEqual(await verify(), { verified: true });
});

test('a witness count that differs from the traces is rejected', () => {
  assert.match(after(({ results }) => { results.rules[0].witnesses += 1; }), /rules does not follow/);
  assert.match(after(({ results }) => { results.classes['confirmed-implementation-defect'] -= 1; }), /classes does not follow/);
  assert.match(after(({ evidence }) => { evidence.lines.splice(3, 1); }), /does not follow/);
  assert.match(after((changed) => { changed.document = changed.document.replace('| Traces by class |', '| Traces by class | 0 more'); }), /tables in the document differ/);
});

test('a stopped or unknown walk may not claim a result', () => {
  const stopped = files.results.runs.findIndex((run) => run.conclusion === 'inconclusive');
  assert.ok(stopped >= 0);
  assert.match(after(({ results }) => { results.runs[stopped].conclusion = 'holds-within-bounds'; }), /claims holds-within-bounds, but its walk is inconclusive/);
  const finished = files.results.runs.findIndex((run) => run.conclusion === 'holds-within-bounds');
  for (const change of [{ verdict: 'unknown' }, { aborted: 'deadline' }, { verdict: 'sampled' }]) {
    assert.match(after(({ results }) => { Object.assign(results.runs[finished], change); }), /claims holds-within-bounds, but its walk is inconclusive/, JSON.stringify(change));
  }
  assert.match(after(({ results }) => { results.rules.find((row) => !row.complete).complete = true; }), /rules does not follow/);
});

test('missing traces, limits, runs, repetitions and controls are rejected', () => {
  assert.match(after(({ evidence }) => { evidence.lines.length = 0; }), /does not follow|no control/);
  assert.match(after(({ results }) => { delete results.limits; }), /the limits are missing/);
  assert.match(after(({ results }) => { results.runs.pop(); }), /not the planned runs/);
  assert.match(after(({ results }) => { results.runs[0].wallMs.pop(); }), /lacks wallMs/);
  assert.match(after(({ results }) => { delete results.budgetProbe; }), /tiny budget is missing/);
  assert.match(after(({ evidence }) => { evidence.lines = evidence.lines.filter((line) => line.kind !== 'control'); }), /no control/);
  assert.match(after(({ evidence }) => { evidence.baseline.run.sources = {}; }), /different delivery code/);
});

test('the recommendation follows from confirmed traces that no existing test shows', () => {
  assert.match(after(({ results }) => { results.recommendation.keepVerifier = !results.recommendation.keepVerifier; }), /recommendation does not follow/);
});
