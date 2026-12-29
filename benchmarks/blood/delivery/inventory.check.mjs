import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { childEnv, createScratch, inventoryErrors, parseArgs, readJson } from './run.mjs';
import { assertTraces, CALLER_OPS, SCENARIOS, traceErrors } from './scenarios.mjs';

const inventory = await readJson('inventory.json');
const copy = (value) => structuredClone(value);
const first = SCENARIOS[0];

test('every existing case has a name, a path and a status, and every scenario belongs to a case', () => {
  assert.deepEqual(inventoryErrors(inventory, SCENARIOS), []);
  const topics = new Set(inventory.tests.flatMap((entry) => entry.topics));
  for (const topic of ['competing-callers', 'poison-repair', 'crash-recovery', 'pane-replacement']) assert.ok(topics.has(topic), topic);
});

test('the inventory check finds missing reasons, unknown scenarios, duplicates and a false replayed mark', () => {
  const broken = copy(inventory);
  broken.tests[1].name = broken.tests[0].name;
  broken.tests[2].scenario = 'no-such-scenario';
  broken.tests[3].status = 'executed';
  Object.assign(broken.tests.at(-1), { status: 'replayed', notReplayed: undefined });
  const errors = inventoryErrors(broken, SCENARIOS).join('\n');
  for (const part of ['duplicate test name', 'unknown scenario', 'neither inspected nor replayed', 'no scenario and no reason', 'marked replayed with no scenario', 'belongs to no existing test']) {
    assert.ok(errors.includes(part), part);
  }
});

test('the inventory describes every caller operation of the trace format once', () => {
  assert.deepEqual(inventory.transitions.map((entry) => entry.op).sort(), Object.keys(CALLER_OPS).sort());
});

test('malformed traces are rejected', () => {
  const cases = {
    'unknown schema': (trace) => { trace.schema = 'other/1'; },
    'unknown operation': (trace) => { trace.actions[0].op = 'read-everything'; },
    'an operation name from Object.prototype': (trace) => { trace.actions[0].op = 'constructor'; },
    'outcome of another operation': (trace) => { trace.actions[0].outcome = 'lost-after'; },
    'unknown actor': (trace) => { trace.actions[0].actor = 'C'; },
    'env action with an outcome': (trace) => { trace.actions[0] = { seq: 1, actor: 'env', op: 'crash', outcome: 'ok' }; },
    'real process id as a claim': (trace) => { trace.initial = { ...trace.initial, pending: '12345' }; },
    'missing marker': (trace) => { trace.initial = { pending: '' }; },
    'unknown event': (trace) => { trace.expect.events[0].type = 'click'; },
    'unknown result': (trace) => { trace.expect.events.push({ type: 'result', actor: 'A', result: 'fine' }); },
    'empty postcondition': (trace) => { trace.expect.post = {}; },
    'precondition outside the trace': (trace) => { trace.requires = [{ before: 99, state: { terminal: true } }]; },
    'precondition on an unknown field': (trace) => { trace.requires = [{ before: 1, state: { pid: 4 } }]; },
    'no actions': (trace) => { trace.actions = []; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const trace = copy(first);
    change(trace);
    assert.notDeepEqual(traceErrors(trace), [], name);
  }
  assert.notDeepEqual(traceErrors(null), []);
});

test('duplicate ids are rejected', () => {
  assert.throws(() => assertTraces([first, copy(first)]), /duplicate id/);
});

test('action order is kept, and a reordered trace is rejected instead of sorted', () => {
  const before = JSON.stringify(SCENARIOS);
  assert.equal(JSON.stringify(assertTraces(SCENARIOS)), before);
  const swapped = copy(first);
  [swapped.actions[0], swapped.actions[1]] = [swapped.actions[1], swapped.actions[0]];
  assert.throws(() => assertTraces([swapped]), /seq must be 1/);
});

test('scratch directories stay inside the managed root and never pass through a symlink', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'blood-delivery-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'real'));
  await symlink(join(root, 'real'), join(root, 'link'));
  assert.ok((await createScratch(join(root, 'real'), root)).includes('run-'));
  await assert.rejects(createScratch(join(root, 'link', 'inner'), root), /symlink/);
  await assert.rejects(createScratch(join(root, '..'), root), /inside the managed/);
  await assert.rejects(createScratch(root, root), /inside the managed/);
  await assert.rejects(createScratch('relative', root), /absolute/);
});

test('child processes inherit nothing, and unknown modes and options are named', () => {
  assert.deepEqual(Object.keys(childEnv('/scratch')).sort(), ['HOME', 'LANG', 'OVERDECK_GATE_ADMITTED', 'PATH', 'TMPDIR', 'TZ']);
  assert.throws(() => parseArgs(['launch']), /Unknown mode "launch"/);
  assert.throws(() => parseArgs(['toString']), /Unknown mode/);
  assert.throws(() => parseArgs(['baseline', '--live', 'yes']), /Unknown or incomplete option/);
});
