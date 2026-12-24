import { test } from 'vitest';
import assert from 'node:assert/strict';
import { brokenLinks, canSave, parse, recognize, rollup, validate } from '../../../packages/xbrief/model.mjs';
import { diff, put } from '../../../src/dashboard/frontend/src/components/xbrief/document/fields.js';

function sample() {
  return { xBRIEFInfo: { version: '0.8' }, plan: { title: 'One', status: 'draft', items: [] } };
}

test('empty plans, arbitrary extensions and deleting an optional value', () => {
  const original = sample();
  const path = ['plan', 'metadata'];
  const added = put(original, path, { 'x-team/notes': [false, null, '', [], 0, '🚀'], constructor: 'wait' });
  const reopened = parse(JSON.stringify(added), original);
  assert.deepEqual(reopened, added);
  assert.deepEqual(put(reopened, path, undefined), original);
  assert.deepEqual(
    diff(original, added).map((d) => d.name),
    ['plan / metadata'],
  );
  assert.throws(() => validate(put(original, ['plan', 'title'], undefined)), /required/);
});

test('round-trips nested legacy aliases and preserves references without upgrading', () => {
  let node = { title: 'End', status: 'pending', id: 'child', participants: ['agent'] };
  for (let i = 0; i < 100; i++) node = { title: 'Group', status: 'pending', subItems: [node] };
  const doc = {
    vBRIEFInfo: { version: '0.5' },
    plan: { ...sample().plan, items: [node], references: ['text', { uri: 'example', type: 'issue' }] },
  };
  assert.deepEqual(parse(JSON.stringify(doc)), doc);
  assert.match(validate(doc).join(' '), /Legacy/);
  assert.throws(() => validate(sample(), doc), /conversion/);
});

test('rejects incompatible versions, unsafe values, invalid dates, statuses and numeric ranges', () => {
  const doc = sample();
  for (const version of ['next', '__proto__', 'constructor', undefined])
    assert.throws(() => validate({ ...doc, xBRIEFInfo: { version } }), /version/);
  for (const n of ['9007199254740993', '1.0000000000000001', '1e500', '1e-500', '-0'])
    assert.throws(() => parse(JSON.stringify(doc).replace('"One"', '"One","n":' + n)), /precision/);
  for (const changes of [
    { created: '2026-10-10' },
    { status: 'oops' },
    { percentComplete: 101 },
    { id: 'bad space' },
  ])
    assert.throws(() => validate(put(doc, ['plan', 'items'], [{ title: 'One', status: 'draft', ...changes }])));
});

test('checks nested endpoints, duplicate ids and dependency cycles', () => {
  const doc = sample();
  const node = (id) => ({ id, title: id, status: 'draft' });
  doc.plan.items = [{ ...node('a'), items: [node('a.1')] }, node('b')];
  doc.plan.edges = [{ from: 'a.1', to: 'b', type: 'x-team/link' }];
  validate(doc);
  assert.throws(() => validate(put(doc, ['plan', 'items', '1', 'id'], 'a.1')), /duplicate/);
  assert.throws(() => validate(put(doc, ['plan', 'edges', '0', 'to'], 'missing')), /missing/);
  doc.plan.edges.push({ from: 'b', to: 'a.1', type: 'blocks' });
  assert.throws(() => validate(doc), /cycle/);
});

test('preserves mirrored child lists when editing a nested field', () => {
  const d = sample();
  const children = [{ id: 'c', title: 'Child', status: 'draft' }];
  d.plan.items.push({ title: 'Parent', status: 'draft', items: children, subItems: structuredClone(children) });
  const changed = put(d, ['plan', 'items', '0', 'items', '0', 'title'], 'Edited');
  assert.equal(parse(JSON.stringify(changed)).plan.items[0].subItems[0].title, 'Edited');
  assert.equal(d.plan.items[0].items[0].title, 'Child');
  // Adding, removing or reordering children edits the list itself.
  const list = put(d, ['plan', 'items', '0', 'items'], [{ id: 'n', title: 'New', status: 'draft' }, ...children]);
  assert.deepEqual(list.plan.items[0].subItems, list.plan.items[0].items);
  // Removing one spelling removes only that one.
  assert.deepEqual(put(d, ['plan', 'items', '0', 'subItems'], undefined).plan.items[0].items, children);
});

test('an unknown version can be read and never saved', () => {
  const doc = { ...sample(), xBRIEFInfo: { version: '0.9' } };
  assert.match(validate(doc).join(' '), /0\.9 is not supported/);
  assert.equal(canSave(doc), false);
  assert.throws(() => validate(doc, doc), /cannot be saved/);
  assert.equal(canSave(sample()), true);
});

test('conflicting child lists are reported and both kept', () => {
  const doc = sample();
  const child = (id) => ({ id, title: id, status: 'draft' });
  doc.plan.items = [{ id: 'a', title: 'A', status: 'draft', items: [child('a.1')], subItems: [child('a.2')] }];
  const reopened = parse(JSON.stringify(doc));
  assert.match(validate(reopened).join(' '), /a has different items and subItems/);
  assert.deepEqual(put(reopened, ['plan', 'items', '0', 'items', '0', 'title'], 'x').plan.items[0].subItems, [child('a.2')]);
});

test('refuses a repeated key instead of dropping the first value', () => {
  const text = JSON.stringify(sample());
  assert.throws(() => parse(text.replace('"One"', '"One","x":{"a":1,"\\u0061":2}')), /a appears twice/);
  // Equal keys in sibling objects, and braces inside strings, are fine.
  parse(text.replace('"One"', '"{\\"a\\":1,","x":[{"a":1},{"a":2}]'));
});

test('recognizes a plan by its name or its content', () => {
  const text = JSON.stringify(sample());
  for (const name of ['a.xbrief.json', 'spec.vbrief.json', '/x/vbrief.json', 'plan.json', 'C:\\plans\\A.XBRIEF.JSON'])
    assert.deepEqual(recognize(name, text), { plan: sample() }, name);
  assert.equal(recognize('package.json', '{"name":"x"}'), null);
  assert.equal(recognize('notes.md', text), null);
  // Overdeck's item status files share the name and are not plans.
  for (const name of ['.pan/continues/PAN-1.xbrief.json', '/repo/.pan/continues/PAN-1.xbrief.json'])
    assert.equal(recognize(name, '{"version":"1"}'), null, name);
  // A mention of the header is not a header.
  assert.equal(recognize('other.json', '{"a":{"xBRIEFInfo":1}}'), null);
  assert.equal(recognize('broken.json', '{"xBRIEFInfo":'), null);
  assert.match(recognize('state.xbrief.json', '{"version":"1"}').reason, /no xBRIEFInfo header/);
  assert.ok(recognize('state.xbrief.json', '{').reason);
  assert.match(recognize('plan.json', '{"xBRIEFInfo":{"version":"0.8"},"plan":{}}').reason, /required/);
});

test('derives the status of an auto container from its children', () => {
  const of = (...states) => rollup({ items: states.map((status) => ({ status })) });
  assert.equal(of('completed', 'completed'), 'completed');
  assert.equal(of('blocked', 'running'), 'running');
  assert.equal(of('failed', 'blocked', 'pending'), 'blocked');
  assert.equal(of('failed', 'pending'), 'failed');
  assert.equal(of('pending', 'pending'), 'pending');
  assert.equal(of('completed', 'pending'), null);
  assert.equal(rollup({ subItems: [{ status: 'auto', items: [{ status: 'running' }] }] }), 'running');
});

test('finds the links an ID rename or a removal breaks and repairs them on request', () => {
  const doc = sample();
  const node = (id, more = {}) => ({ id, title: id, status: 'draft', ...more });
  doc.plan.items = [node('a'), node('b', { planRef: '#a' }), node('c', { planRefs: ['#a', 'file://./x.json#a'] })];
  doc.plan.edges = [
    { from: 'a', to: 'b', type: 'blocks', note: 'kept' },
    { from: 'b', to: 'c', type: 'x-team/link' },
  ];
  assert.deepEqual(brokenLinks(doc, doc).links, []);
  const renamed = put(doc, ['plan', 'items', '0', 'id'], 'z');
  const { links, fix } = brokenLinks(doc, renamed);
  assert.deepEqual(links.map((l) => [l.text, l.next]), [['a → b', 'z'], ['#a', 'z'], ['#a', 'z']]);
  assert.throws(() => validate(renamed), /missing/);
  const fixed = fix();
  validate(fixed);
  assert.deepEqual(fixed.plan.edges, [{ ...doc.plan.edges[0], from: 'z' }, doc.plan.edges[1]]);
  assert.equal(fixed.plan.items[1].planRef, '#z');
  // A reference into another file is that file's business.
  assert.deepEqual(fixed.plan.items[2].planRefs, ['#z', 'file://./x.json#a']);
  const removed = brokenLinks(doc, put(doc, ['plan', 'items', '0'], undefined)).fix();
  validate(removed);
  assert.deepEqual(removed.plan.edges, [doc.plan.edges[1]]);
  assert.deepEqual(removed.plan.items[0], node('b'));
});
