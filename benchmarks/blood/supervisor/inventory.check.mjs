import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { API_CONTRACT, assertTraces, brokenRules, inventoryErrors, parseActions, RULES, scenarioErrors, SITUATIONS, traceErrors } from './trace.mjs';

const readJson = async (name) => JSON.parse(await readFile(new URL(name, import.meta.url), 'utf8'));
const inventory = await readJson('inventory.json');
const scenarios = await readJson('scenarios.json');
const first = scenarios[0];
const byId = (id) => scenarios.find((scenario) => scenario.id === id);
const changed = (value, change) => { const copy = structuredClone(value); change(copy); return copy; };

test('every existing case says what is real, what is a double, and which scenario covers it or why none does', () => {
  assert.deepEqual(inventoryErrors(inventory, scenarios), []);
  assert.equal(inventory.tests.length, 24);
});

test('the inventory check names each kind of gap', () => {
  const cases = {
    'has no scenario and no reason': (copy) => { delete copy.tests.find((entry) => entry.scenario === null).reason; },
    'duplicate test name': (copy) => { copy.tests[1].name = copy.tests[0].name; },
    'names the unknown scenario no-such-scenario': (copy) => { copy.tests[0].scenario = 'no-such-scenario'; },
    'does not say what is real': (copy) => { copy.tests[0].real = []; },
    'does not say what is a double': (copy) => { delete copy.tests[0].doubles; },
    'needs a name, a path and a line': (copy) => { delete copy.tests[0].line; },
    'the hold points must be': (copy) => { copy.holdPoints.pop(); },
  };
  for (const [message, change] of Object.entries(cases)) {
    assert.match(inventoryErrors(changed(inventory, change), scenarios).join('\n'), new RegExp(message), message);
  }
});

test('each listed situation has one valid scenario, and a removed one is missed', () => {
  assert.equal(SITUATIONS.length, 18);
  assert.deepEqual(scenarioErrors(scenarios), []);
  for (const id of SITUATIONS) {
    assert.deepEqual(scenarioErrors(scenarios.filter((scenario) => scenario.id !== id)), [`the situation ${id} has no scenario`]);
  }
});

test('traceErrors names every kind of malformed trace', () => {
  const cases = {
    'schema must be': (trace) => { trace.schema = 'other/1'; },
    'unknown actor "C"': (trace) => { trace.actions[0].actor = 'C'; },
    'unknown actor "constructor"': (trace) => { trace.actions[0].actor = 'constructor'; },
    'unknown operation "listen"': (trace) => { trace.actions[0].op = 'listen'; },
    'unknown operation "echo" for A': (trace) => { trace.actions[0].op = 'echo'; },
    'unknown outcome "lost" for start': (trace) => { trace.actions[0].outcome = 'lost'; },
    'unknown outcome "ok" for menu-open': (trace) => { trace.actions[0] = { seq: 1, actor: 'env', op: 'menu-open', outcome: 'ok' }; },
    'seq must be 1': (trace) => { trace.actions[0].seq = 2; },
    'actions must be a non-empty list': (trace) => { trace.actions = []; },
    'unknown event "click"': (trace) => { trace.expect.events[0].type = 'click'; },
    'events\\[0\\]\\.seq is not valid': (trace) => { trace.expect.events[0].seq = 99; },
    'events\\[2\\]\\.told is not valid': (trace) => { trace.expect.events[2].told = 'fine'; },
    'unknown probe "maybe"': (trace) => { trace.expect.probe = 'maybe'; },
    'unknown rule "no-luck"': (trace) => { trace.expect.rules = ['no-luck']; },
    'expect\\.post is empty': (trace) => { trace.expect.post = {}; },
    'post\\.composer is not valid': (trace) => { delete trace.expect.post.composer; },
    'expect\\.post\\.accepted is not what': (trace) => { trace.expect.post.accepted = { 1: ['A1', 'B1'] }; },
    'expect\\.rules must be \\[\\]': (trace) => { trace.expect.rules = ['false-success']; },
    'expect is missing': (trace) => { delete trace.expect; },
    'call must be an object': (trace) => { delete trace.call; },
  };
  for (const [message, change] of Object.entries(cases)) assert.match(traceErrors(changed(first, change)).join('\n'), new RegExp(message), message);
  assert.deepEqual(traceErrors(null), ['trace must be an object']);
  assert.throws(() => assertTraces([first, first]), /duplicate id/);
});

test('actions keep their order, and a reordered trace is rejected instead of sorted', () => {
  const before = JSON.stringify(scenarios);
  assert.equal(JSON.stringify(assertTraces(scenarios)), before);
  const swapped = changed(first, ({ actions }) => { [actions[0], actions[1]] = [actions[1], actions[0]]; });
  const order = JSON.stringify(swapped);
  assert.throws(() => assertTraces([swapped]), /seq must be 1/);
  assert.equal(JSON.stringify(swapped), order);
});

test('the message ID and the key are separate, and a shared message ID is an API contract', () => {
  const reused = byId('reused-message-id');
  assert.equal(reused.label, API_CONTRACT);
  assert.notEqual(reused.call.messageId, reused.call.dedupKey);
  assert.deepEqual(reused.expect.events.at(-1), { seq: 7, type: 'result', attempt: 'A2', told: 'dropped', path: 'tmux' });
  assert.deepEqual(reused.expect.post.accepted, { 1: ['A1'] });
  assert.deepEqual(scenarios.filter((scenario) => scenario.call.messageId !== null), [reused]);
  assert.match(traceErrors(changed(reused, (trace) => { delete trace.label; })).join('\n'), /api-contract/);
});

test('each rule breaks on a small row of its own, and a replaced pane starts a new count', () => {
  const submit = (seq, attempt, copies, incarnation = 1) => ({ seq, type: 'supervisor-submit', attempt, incarnation, copies, menu: false });
  const result = (seq, attempt, told) => ({ seq, type: 'result', attempt, told, path: null });
  const row = (lines, events, probe = 'deduplicated', post = {}) => brokenRules({ actions: parseActions(lines), events, post: { socket: true, menu: false, ...post }, probe });
  const cases = {
    'duplicate-in-attempt': row(['A start'], [submit(1, 'A1', ['A1', 'A1'])]),
    'duplicate-on-retry': row(['A start'], [submit(1, 'A1', ['A1']), submit(1, 'A2', ['A2'])]),
    'duplicate-across-callers': row(['A start'], [submit(1, 'A1', ['A1']), submit(1, 'B1', ['B1'])]),
    'crossed-after-ambiguous': row(['A start', 'A reply lost'], [{ seq: 2, type: 'fallback-attempt', attempt: 'A1' }]),
    'false-success': row(['A start'], [result(1, 'A1', 'deduplicated'), submit(1, 'A1', ['A1'])]),
    'reservation-leak': row(['A start'], [], 'unanswered'),
    'no-progress': row(['A start', 'A timeout', 'A start'], [result(3, 'A2', 'ambiguous')]),
  };
  assert.deepEqual(Object.keys(cases), RULES);
  for (const [rule, broken] of Object.entries(cases)) assert.deepEqual(broken, [rule]);
  // The first matching rule counts: A1 again, although A2 and B1 are there too.
  assert.deepEqual(row(['A start'], [submit(1, 'A1', ['A1']), submit(1, 'A1', ['A1'])]), ['duplicate-in-attempt']);
  assert.deepEqual(row(['A start'], [submit(1, 'A1', ['A1']), submit(1, 'A2', ['A2'], 2)]), []);
  // A fault that is still active excuses an error; so does one that ended after the attempt started.
  assert.deepEqual(row(['env socket-missing', 'A start'], [result(2, 'A1', 'supervisor-failed')], 'injected', { socket: false }), []);
  assert.deepEqual(row(['A start', 'env menu-open', 'env menu-close'], [result(3, 'A1', 'menu-blocked')]), []);
});
