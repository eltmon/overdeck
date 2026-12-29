/** PAN-7963: the frozen answers of the shipped reader, and an oracle that notices every kind of wrong answer. */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { createScratch, HELD_OUT_SEED, SEED, T0 } from './fixtures.mjs';
import { orderedActivity, sha256 } from './metrics.mjs';
import { askOracle, casesFor, EDGE_CASES, findCaseDifferences, findDifference, SURPRISES, writeCase } from './oracle.mjs';

/** SHA-256 over the ordered answers to every case of both seeds. It changes only when the shipped reader does. */
const FROZEN = '8d640dce843ec32c24eee454561cf1c8efa7e8469b4725912d4a4f5382b6e343';

let scratch;
before(() => { scratch = createScratch(); });
after(() => { rmSync(scratch, { recursive: true, force: true }); });
const folder = (name) => { const path = join(scratch, name); mkdirSync(path); return path; };

for (const [index, testCase] of EDGE_CASES.entries()) {
  if (testCase.expect === undefined) continue;
  test(`shipped reader: ${testCase.name}`, async () => {
    const actual = await askOracle(writeCase(scratch, `expected-${index}`, testCase));
    if (testCase.expect === null) assert.equal(actual, null);
    else for (const [field, value] of Object.entries(testCase.expect)) assert.deepEqual(actual[field], value, field);
  });
}

test('the answers to all cases of both seeds are the frozen ones', async () => {
  const answers = [];
  for (const seed of [SEED, HELD_OUT_SEED]) {
    const root = folder(`frozen-${seed}`);
    for (const [index, testCase] of casesFor(seed).entries()) answers.push([testCase.name, orderedActivity(await askOracle(writeCase(root, `case-${index}`, testCase)))]);
  }
  assert.equal(sha256(JSON.stringify(answers)), FROZEN);
});

const good = () => ({ firstAt: T0, lastAt: T0 + 90, model: [[T0, T0 + 10], [T0 + 20, T0 + 30]], tool: [], gateCommand: [[T0 + 1, T0 + 2], [T0 + 1, T0 + 80]], queuedGate: true, folders: ['/a', '/b'] });
for (const [name, change, message] of [
  ['an altered timestamp', (activity) => { activity.model[1][0] += 1; }, /model\[1\]/],
  ['an altered first time', (activity) => { activity.firstAt += 1; }, /firstAt/],
  ['reordered folders', (activity) => { activity.folders.reverse(); }, /folders\[0\]/],
  ['reordered intervals', (activity) => { activity.model.reverse(); }, /model\[0\]/],
  ['a lost notification', (activity) => { activity.gateCommand.pop(); }, /gateCommand: expected 2 entries, got 1/],
  ['a duplicated interval', (activity) => { activity.model.push(activity.model[1]); }, /model: expected 2 entries, got 3/],
  ['a changed flag', (activity) => { activity.queuedGate = false; }, /queuedGate/],
  ['a time that is not a whole number', (activity) => { activity.lastAt += 0.5; }, /lastAt has the wrong shape/],
  ['a time as text', (activity) => { activity.tool = [['1', '2']]; }, /tool has the wrong shape/],
  ['a missing field', (activity) => { delete activity.tool; }, /tool has the wrong shape/],
  ['an unknown field', (activity) => { activity.note = 1; }, /unknown field note/],
]) {
  test(`the oracle rejects ${name}`, () => {
    const activity = good();
    assert.equal(findDifference(good(), activity), null);
    change(activity);
    assert.match(findDifference(good(), activity), message);
  });
}

test('the oracle tells null from an empty activity', () => {
  const empty = { firstAt: null, lastAt: null, model: [], tool: [], gateCommand: [], queuedGate: false, folders: [] };
  assert.match(findDifference(null, empty), /expected null, got an activity/);
  assert.match(findDifference(empty, null), /expected an activity, got null/);
  assert.equal(findDifference(null, null), null);
  assert.match(findDifference(empty, undefined), /got undefined/);
});

test('a contender that drops the last record, or throws, is found', async () => {
  const lossy = async (query) => {
    const activity = await askOracle(query);
    if (activity?.model.length) activity.model.pop();
    return activity;
  };
  const found = await findCaseDifferences(folder('lossy'), EDGE_CASES, lossy);
  assert.ok(found.some(({ name, difference }) => name === 'story' && difference === 'model: expected 3 entries, got 2'));
  const thrown = await findCaseDifferences(folder('throws'), EDGE_CASES.slice(0, 1), async () => { throw new Error('no'); });
  assert.deepEqual(thrown, [{ name: 'story', difference: 'threw no' }]);
});

test('the cases cover the cutoff on both sides, branch scope, broken input and nested subagents', () => {
  const names = new Set(EDGE_CASES.map(({ name }) => name));
  assert.equal(names.size, EDGE_CASES.length);
  for (const name of ['gap of exactly ten minutes', 'gap one millisecond over', 'wrong branch', 'broken JSON', 'unterminated last line', 'invalid UTF-8', 'subagents and workflow subagents', 'missing file', 'unknown kind', 'twenty-one folders']) assert.ok(names.has(name), name);
  for (const surprise of SURPRISES) {
    const [, name] = /case "([^"]+)"/.exec(surprise);
    assert.ok(names.has(name), name);
  }
});
