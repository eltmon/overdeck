/**
 * The field coverage matrix of the plan viewer (PAN-6949), one row for each
 * property the 0.6, 0.7 and 0.8 schemas declare, each rule only the written
 * spec states, and each field Overdeck adds. Every row is proved here: the
 * fixture holds the field, the editor's own lookup finds its control, one edit
 * changes that field alone, and a save and reopen keeps the rest of the tree.
 *
 * packages/xbrief/COVERAGE.tsv is this table. A new declaration without a
 * viewer section fails here; so does a table that is out of date. Rewrite it:
 *   XBRIEF_COVERAGE=write npx vitest run tests/unit/xbrief/coverage.test.ts
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { brokenLinks, canSave, parse, resolve, schemas, validate } from '../../../packages/xbrief/model.mjs';
import { at, diff, extra, fields, put, schemaAt, words } from '../../../src/dashboard/frontend/src/components/xbrief/document/fields.js';
import { PERSISTED_XBRIEF_FIELDS } from '../../../src/lib/xbrief/persisted-fields.js';

const table = new URL('../../../packages/xbrief/COVERAGE.tsv', import.meta.url);
const fixture = JSON.parse(await readFile(new URL('../../../docs/design/mockups/xbrief/source/all.xbrief.json', import.meta.url), 'utf8'));
// The same document with every field Overdeck adds.
const overdeck = JSON.parse(await readFile(new URL('../../../packages/xbrief/test/overdeck.xbrief.json', import.meta.url), 'utf8'));
const HEAD = ['version', 'field', 'declaration', 'read', 'write', 'validation', 'fixture', 'test'];
const rows = new Map<string, string[][]>();

const ITEM_SECTIONS = {
  title: 'Item heading', props: 'Work details', timing: 'Schedule & location', people: 'People & comments',
  provenance: 'Revision & locks', links: 'Related plans & links',
};
const METADATA_SECTIONS = { scope: 'Files in scope', tests: 'Verification', requirements: 'Requirements', ownership: 'Ownership', work: 'Work details / Execution rules' };
const find = (sections, name) => Object.entries(sections).find(([group]) => words(fields[group]).includes(name))?.[1];

/** Where the viewer shows a value and where its control opens. Fails for a field no section holds. */
function section([top, group, index, field, key]) {
  if (top.endsWith('BRIEFInfo')) return 'Plan overview / Document';
  if (!group) return 'Plan overview';
  if (group === 'items') {
    if (!field) return 'Work items';
    if (field === 'items' || field === 'subItems') return 'Child items';
    if (field === 'narrative') return 'Item narratives';
    if (field === 'metadata') return (key && find(METADATA_SECTIONS, key)) || 'Work item metadata';
    return find(ITEM_SECTIONS, field) ?? assert.fail('No item section for ' + field);
  }
  if (group === 'edges') return 'Dependency map / Relationships';
  if (group === 'narratives') return 'Plan overview / Narratives';
  if (group === 'metadata' && words(fields.behaviors).includes(index)) return 'Expected behavior';
  if (group === 'metadata') return words(fields.policy).includes(index) ? 'Planning policy' : 'Plan metadata';
  return (
    find({ about: 'Plan details', revision: 'Revision history', refs: 'References', decisions: 'Decisions' }, group) ??
    assert.fail('No plan section for ' + group)
  );
}

function controlOf(rule, value) {
  if (rule.enum) return 'select';
  if (rule.format === 'date-time') return 'date and time';
  const type = rule.type ?? (Array.isArray(value) ? 'array' : typeof value);
  return { array: 'list', object: 'fields', integer: 'number', number: 'number', boolean: 'select' }[type] ?? 'text';
}

/** Another valid value for a field: the smallest edit its control can make. */
function edited(rule, value) {
  if (rule.enum) return rule.enum.find((v) => v !== value && v !== 'auto');
  if (rule.format === 'date-time') return '2027-02-03T04:05:06+01:00';
  if (Array.isArray(value)) {
    if (rule.minItems) return value.map((v) => v + 1);
    return [...value, value[0]?.title && value[0].status ? { title: 'Added', status: 'draft' } : structuredClone(value[0] ?? 'Added')];
  }
  if (typeof value === 'number') return value + 1;
  if (typeof value === 'boolean') return !value;
  if (value && typeof value === 'object') return { ...value, 'x-team/added': [null, false, 0, ''] };
  return rule.pattern?.startsWith('^(#') ? 'https://example.org/edited' : value + 'x';
}

/** Edit one field, repair the links an ID change breaks, save, reopen and compare the whole tree. */
function roundTrip(doc, path, value) {
  let next = put(doc, path, value);
  const { links, fix } = brokenLinks(doc, next);
  if (links.length) next = fix();
  const reopened = parse(JSON.stringify(next, null, 2), doc);
  assert.deepEqual(reopened, next, path.join('/'));
  if (!links.length) {
    assert.ok(diff(doc, reopened).length > 0, path.join('/'));
    assert.deepEqual(put(reopened, path, at(doc, path)), doc, 'only ' + path.join('/') + ' may change');
  }
}

/** Every `properties` declaration in a schema, by JSON pointer. */
function declarations(schema) {
  const out = new Map();
  (function walk(node, pointer) {
    if (Array.isArray(node)) return node.forEach((child, i) => walk(child, pointer + '/' + i));
    if (!node || typeof node !== 'object') return;
    for (const [key, child] of Object.entries(node)) {
      if (key === 'properties' || key === '$defs')
        for (const [name, rule] of Object.entries(child)) {
          const where = pointer + '/' + key + '/' + name;
          if (key === 'properties') out.set(where, { rule, required: node.required?.includes(name) ?? false });
          walk(rule, where);
        }
      else walk(child, pointer + '/' + key);
    }
  })(schema, '');
  return out;
}

/** The schema nodes that describe a value, through references and composition, with their pointers. */
function nodesOf(root, node, pointer) {
  if (node?.$ref) return nodesOf(root, root.$defs[node.$ref.split('/').pop()], node.$ref.slice(1));
  if (node?.allOf) return node.allOf.flatMap((part, i) => nodesOf(root, part, pointer + '/allOf/' + i));
  return node && typeof node === 'object' ? [[node, pointer]] : [];
}

for (const [version, root] of Object.entries(schemas)) {
  test('reads, edits and round-trips every property the ' + version + ' schema declares', () => {
    const doc = structuredClone(fixture);
    doc.xBRIEFInfo.version = version;
    const declared = declarations(root);
    assert.equal(declared.size, { 0.6: 130, 0.7: 129, 0.8: 135 }[version]);
    const seen = new Map();
    // Breadth first, so a recursive type is checked at its shallowest place.
    const queue = [{ nodes: nodesOf(root, root, ''), path: [] }];
    for (const { nodes, path } of queue)
      for (const [node, pointer] of nodes) {
        for (const [name, child] of Object.entries(node.properties ?? {})) {
          const where = pointer + '/properties/' + name;
          if (seen.has(where)) continue;
          seen.set(where, [...path, name]);
          queue.push({ nodes: nodesOf(root, child, where), path: [...path, name] });
        }
        if (node.items) queue.push({ nodes: nodesOf(root, node.items, pointer + '/items'), path: [...path, '0'] });
      }
    assert.deepEqual([...declared.keys()].filter((pointer) => !seen.has(pointer)), [], 'unmapped declarations');

    rows.set(version, [...declared].map(([pointer, { rule, required }]) => {
      const path = seen.get(pointer);
      const value = at(doc, path);
      assert.notEqual(value, undefined, 'fixture misses ' + path.join('/'));
      const control = schemaAt(root, path);
      assert.deepEqual(control, resolve(root, at(root, pointer.slice(1).split('/')).$ref || rule.allOf ? control : rule), pointer);

      if (path.at(-1) === 'version' && path.length === 2) {
        assert.throws(() => parse(JSON.stringify(put(doc, path, '0.5')), doc), /conversion/);
      } else {
        // An edge endpoint must name an item.
        roundTrip(doc, path, /^(from|to)$/.test(path.at(-1)) ? 'read.local' : edited(control, value));
      }
      for (const variant of control.enum ?? []) if (variant !== value && variant !== 'auto') roundTrip(doc, path, variant);
      if (control.enum) assert.throws(() => validate(put(doc, path, 'not-a-variant')), /must be one of/, pointer);
      if (control.format) assert.throws(() => validate(put(doc, path, '2026-01-01')), /timestamp|valid string/, pointer);
      const missing = () => validate(put(doc, path, undefined));
      // Old plans have references without a type. They open with a note.
      if (path.join('/') === 'plan/references/0/type') assert.match(missing().join(' '), /Reference without a type/);
      else if (required) assert.throws(missing, /required|header|version|must be an object/, pointer);
      else {
        // Removing an item's ID also removes the links to it, as the editor offers.
        const { links, fix } = brokenLinks(doc, put(doc, path, undefined));
        const without = fix();
        const reopened = parse(JSON.stringify(without), doc);
        assert.deepEqual(reopened, without);
        // Adding the absent field again gives the same document, whatever its position.
        if (!links.length) assert.deepEqual(parse(JSON.stringify(put(reopened, path, value)), doc), doc);
      }

      const limits = [control.enum?.join(' | '), control.format, control.pattern, control.const && 'const ' + control.const,
        control.minLength && 'not empty', control.minimum != null && 'min ' + control.minimum, control.maximum != null && 'max ' + control.maximum,
        control.minItems && 'length ' + control.minItems].filter(Boolean).join('; ');
      return [version, pointer, (required ? 'required ' : 'optional ') + (rule.$ref?.split('/').pop() ?? rule.type ?? (rule.allOf ? 'composed' : 'any')),
        section(path), section(path) + ': ' + controlOf(control, value), limits || 'type', '/' + path.join('/'), 'edit, save, reopen'];
    }));
  });
}

test('applies each rule that only the written specification states', () => {
  const node = (id, over = {}) => ({ id, title: id, status: 'draft', ...over });
  const doc = (over = {}) => ({ xBRIEFInfo: { version: '0.8' }, plan: { title: 'P', status: 'draft', items: [node('a'), node('b')], ...over } });
  const refused = (over, why) => assert.throws(() => validate(doc(over)), why);
  const noted = (over, why) => assert.match(validate(doc(over)).join(' '), why);
  const edge = (from, to) => ({ from, to, type: 'blocks' });
  const rules = {
    '§4.2.1 items and subItems that differ': () => noted({ items: [node('a', { items: [node('a.1')], subItems: [] })] }, /different items and subItems/),
    '§4.3 IDs are unique in a plan': () => refused({ items: [node('a', { items: [node('a')] })] }, /duplicate ID/),
    '§4.3 child IDs start with the parent ID': () => noted({ items: [node('a', { items: [node('x')] })] }, /parent ID/),
    '§4.5 auto needs a container with children': () => {
      refused({ items: [node('a', { status: 'auto', type: 'group' })] }, /auto status/);
      refused({ items: [node('a', { status: 'auto', items: [node('a.1')] })] }, /auto status/);
      validate(doc({ items: [node('a', { status: 'auto', type: 'epic', items: [node('a.1')] })] }));
    },
    '§6.3 custom edge types are kept': () => validate(doc({ edges: [{ from: 'a', to: 'b', type: 'reviewed-by', note: 1 }] })),
    '§6.4 edges form no cycle': () => refused({ edges: [edge('a', 'b'), edge('b', 'a')] }, /cycle/),
    '§6.4 edge endpoints exist': () => refused({ edges: [edge('a', 'gone')] }, /missing item/),
    '§7.1 extension names': () => noted({ 'x-Bad': 1 }, /Extension names/),
    '§9.1 one plan, no todoList or playbook': () => assert.throws(() => validate({ ...doc(), todoList: {} }), /plan document/),
    'participants as IDs instead of objects': () => noted({ items: [node('a', { participants: ['me'] })] }, /Legacy text references/),
    'reference types without the x-xbrief/ prefix': () => noted({ references: [{ uri: 'https://x.org', type: 'issue' }] }, /Legacy reference types/),
    'unknown versions are read only': () => {
      const future = { ...doc(), xBRIEFInfo: { version: '1.2' } };
      assert.match(validate(future).join(' '), /not supported/);
      assert.equal(canSave(future), false);
    },
  };
  for (const check of Object.values(rules)) check();
  rows.set('spec', Object.keys(rules).map((rule) => ['spec', rule, 'written rule', 'Plan overview / Document notes', 'any editor',
    'message before saving', 'coverage.test.ts', 'accepted, noted or refused']));
});

test('reads, edits and round-trips every field Overdeck adds', () => {
  const core = resolve(schemas['0.8'], schemas['0.8'].$defs.PlanItem).properties;
  const planCore = resolve(schemas['0.8'], schemas['0.8'].$defs.Plan).properties;
  const infoCore = schemas['0.8'].$defs.xBRIEFInfo.properties;
  const group = (...names) => names.flatMap((name) => words(fields[name]));
  const persisted = PERSISTED_XBRIEF_FIELDS;
  const wanted = [
    [['xBRIEFInfo'], [...persisted.xBRIEFInfo, 'inspectionPolicy'].filter((k) => !(k in infoCore))],
    [['plan'], [...persisted.plan, ...group('about', 'revision', 'refs', 'decisions')].filter((k) => !(k in planCore))],
    [['plan', 'metadata'], [...persisted.planMetadata, ...group('policy', 'behaviors')]],
    [['plan', 'items', '0'], [...persisted.item, ...group('title', 'props', 'timing', 'people', 'provenance', 'links')].filter((k) => !(k in core))],
    [['plan', 'items', '0', 'metadata'], [...persisted.itemMetadata, ...group('scope', 'tests', 'work', 'requirements', 'ownership')]],
  ] as Array<[string[], string[]]>;
  const out: string[][] = [];
  for (const [parent, names] of wanted)
    for (const name of new Set(names)) {
      const path = [...parent, name];
      if (parent.at(-1) === 'metadata' && parent.length === 2) assert.ok(group('policy', 'behaviors').includes(name), 'No plan section for ' + name);
      if (parent.at(-1) === 'metadata' && parent.length === 4) assert.ok(find(METADATA_SECTIONS, name), 'No item section for ' + name);
      const control = schemaAt(schemas['0.8'], path);
      const values = control.enum ?? { array: [['one'], []], boolean: [true, false], integer: [0, 3] }[control.type] ?? ['Text', ''];
      const held = at(overdeck, path);
      assert.notEqual(held, undefined, 'overdeck.xbrief.json misses ' + path.join('/'));
      for (const value of values) if (JSON.stringify(value) !== JSON.stringify(held)) roundTrip(overdeck, path, value);
      const without = parse(JSON.stringify(put(overdeck, path, undefined)), overdeck);
      assert.equal(at(without, path), undefined);
      assert.deepEqual(put(without, path, held), overdeck);
      out.push(['overdeck', '/' + path.join('/'), 'optional ' + (control.enum ? 'enum' : control.type ?? 'text'), section(path),
        section(path) + ': ' + controlOf(control, values[0]), control.enum?.join(' | ') ?? 'type', 'overdeck.xbrief.json', 'edit, remove, add, save, reopen']);
    }
  assert.ok(Object.keys(extra).every((name) => name === 'metadata' || out.some((row) => row[1].endsWith('/' + name))), 'a control without a field');
  rows.set('overdeck', out);
});

test('the committed coverage table is current', async () => {
  const text = [HEAD, ...['0.6', '0.7', '0.8', 'spec', 'overdeck'].flatMap((name) => rows.get(name) ?? assert.fail(name + ' has no rows'))]
    .map((row) => row.join('\t')).join('\n') + '\n';
  if (process.env.XBRIEF_COVERAGE === 'write') await writeFile(table, text);
  assert.equal(await readFile(table, 'utf8'), text);
});
