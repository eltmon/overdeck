import { resolve } from '../../../../../../../packages/xbrief/model.mjs';
const nested = (x) => x !== null && typeof x === 'object';
const human = (k) =>
  String(k)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .replace(/^./, (c) => c.toUpperCase());
const at = (obj, path) => path.reduce((v, k) => v?.[k], obj);
function put(obj, path, value) {
  if (!path.length) return value;
  const [k, ...rest] = path,
    a = Array.isArray(obj),
    copy = a ? obj.slice() : { ...obj };
  if (!rest.length && value === undefined) {
    if (a) copy.splice(+k, 1);
    else delete copy[k];
  } else
    Object.defineProperty(copy, k, {
      value: put(obj?.[k], rest, value),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  // Some historical plans carry both spellings of the same child list.
  // Keep them in step only when editing inside an existing mirrored pair.
  if (
    (rest.length || Array.isArray(value)) &&
    (k === 'items' || k === 'subItems') &&
    Array.isArray(obj?.items) &&
    Array.isArray(obj?.subItems) &&
    JSON.stringify(obj.items) === JSON.stringify(obj.subItems)
  )
    copy[k === 'items' ? 'subItems' : 'items'] = copy[k];
  return copy;
}
const prop = (s, k) =>
  s.type === 'array'
    ? s.items
    : Object.hasOwn(s.properties || {}, k)
      ? s.properties[k]
      : s.additionalProperties;
const typeOf = (s, v) =>
  v === null
    ? 'null'
    : Array.isArray(v)
      ? 'array'
      : typeof v === 'object'
        ? 'object'
        : v !== undefined
          ? typeof v
          : s.type || (s.properties ? 'object' : 'string');
function newValue(root, s) {
  s = resolve(root, s);
  if (s.const !== undefined) return s.const;
  if (s.enum) return s.enum[0];
  switch (typeOf(s, undefined)) {
    case 'object':
      return Object.fromEntries((s.required || []).map((k) => [k, newValue(root, prop(s, k))]));
    case 'array':
      return [];
    case 'number':
    case 'integer':
      return s.minimum ?? 0;
    case 'boolean':
      return false;
    case 'null':
      return null;
    default:
      return '';
  }
}
function diff(a, b, path = [], out = []) {
  if (a === b) return out;
  if (nested(a) && nested(b) && Array.isArray(a) === Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
      diff(Object.hasOwn(a, k) ? a[k] : undefined, Object.hasOwn(b, k) ? b[k] : undefined, [...path, k], out);
  } else out.push({ name: path.map((k) => (/^\d+$/.test(k) ? '#' + (+k + 1) : k)).join(' / '), a, b });
  return out;
}
const list = (v) => (Array.isArray(v) ? v : []),
  txt = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const words = (s) => s.split(' ').filter(Boolean);
const kids = (t) => list(t?.items ?? t?.subItems),
  childKey = (t) => (t?.items ? 'items' : t?.subItems ? 'subItems' : 'items');
const countAC = (t) =>
  kids(t).reduce((s, i) => s + (i.metadata?.kind === 'acceptance_criterion' ? 1 : 0) + countAC(i), 0);
const fields = {
  title: 'title summary type id',
  props: 'status priority percentComplete repo',
  timing: 'startDate dueDate endDate timezone recurrence reminders location',
  people: 'participants classification relatedComments',
  provenance: 'uid sequence created updated completed lastModifiedBy lockedBy',
  links: 'planRef planRefs uris tags releasePrereqs',
  scope: 'files_scope files_scope_confidence',
  tests: 'verify_commands expected_outputs requiresInspection inspectionDepth',
  work: 'kind difficulty readiness phase issueLabel requiresSynthesis parallelSafeReason foundationFor',
  requirements: 'traces',
  ownership: 'owns excludes reviews interfaces',
  about: 'title id status author tags reviewers timezone memberProjects',
  revision: 'uid sequence created updated agent lastModifiedBy changeLog fork',
  refs: 'references uris',
  decisions: 'autoDecisions',
  behaviors: 'expectedBehaviors',
  policy: 'canonicalFilename promotionIntent docsJustification sizeJustification tiered_execution integrationChecks',
};
/** Where a path leads, in the names the viewer shows. */
const crumbs = (doc, path) =>
  path.map((k, i) => {
    const v = at(doc, path.slice(0, i + 1));
    return /^\d+$/.test(k) ? v?.id || v?.title || v?.summary || '#' + (+k + 1) : k === 'items' ? 'Work items' : human(k);
  });
/** Whether a field's name, or anything inside it, contains the search text. */
function mentions(name, value, text) {
  if (!text) return true;
  const q = text.trim().toLowerCase();
  if ([String(name), human(name)].some((s) => s.toLowerCase().includes(q))) return true;
  if (nested(value)) return Object.entries(value).some(([k, v]) => mentions(Array.isArray(value) ? '' : k, v, text));
  return value !== undefined && String(value).toLowerCase().includes(q);
}
/** A copy of a list entry. A copied work item gets new IDs, because IDs are unique in a plan. */
function duplicate(entry, ids) {
  const copy = structuredClone(entry);
  if (typeof entry?.id !== 'string' || !('title' in entry)) return copy;
  const free = (id) => {
    let next = id + '-copy';
    for (let n = 2; ids.includes(next); n++) next = id + '-copy-' + n;
    return next;
  };
  const root = free(entry.id);
  (function rename(item) {
    if (item.id === entry.id || item.id?.startsWith(entry.id + '.')) item.id = root + item.id.slice(entry.id.length);
    else if (item.id) item.id = free(item.id);
    [...list(item.items), ...list(item.subItems)].forEach(rename);
  })(copy);
  return copy;
}
const arr = { type: 'array', items: { type: 'string' } },
  choices = (str) => ({ enum: words(str) });
const extra = {
  inspectionPolicy: choices('auto never fast deep'),
  repo: {},
  autoDecisions: {
    type: 'array',
    items: { type: 'object', properties: { summary: {}, rationale: {} }, required: ['summary'] },
  },
  expectedBehaviors: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        id: {},
        expected: {},
        basis: choices('explicit inferred'),
        source: { type: 'object' },
        foundBy: choices('planner critic'),
        decision: { type: 'object' },
      },
      required: ['id', 'expected', 'basis', 'source', 'foundBy'],
    },
  },
  traces: arr,
  owns: arr,
  excludes: arr,
  reviews: arr,
  interfaces: {
    type: 'array',
    items: { type: 'object', properties: { name: {}, expects: {} }, required: ['name', 'expects'] },
  },
  integrationChecks: {
    type: 'array',
    items: {
      type: 'object',
      properties: { interface: {}, owner: {}, check: {} },
      required: ['interface', 'owner', 'check'],
    },
  },
  files_scope: arr,
  files_scope_confidence: choices('low medium high'),
  verify_commands: arr,
  expected_outputs: arr,
  requiresInspection: { type: 'boolean' },
  requiresSynthesis: { type: 'boolean' },
  phase: { type: 'integer' },
  difficulty: choices('trivial simple medium complex expert'),
  readiness: choices('ready sequential needs_refinement'),
  promotionIntent: choices('automatic manual'),
  tiered_execution: choices('on off'),
  kind: choices('docs api backend frontend infra test refactor design spike acceptance_criterion'),
  memberProjects: arr,
  releasePrereqs: { type: 'array', items: { type: 'object' } },
  metadata: { type: 'object' },
};
function schemaAt(root, path) {
  return path.reduce(
    (v, k) =>
      resolve(
        root,
        nested(prop(v, k === 'vBRIEFInfo' ? 'xBRIEFInfo' : k))
          ? prop(v, k === 'vBRIEFInfo' ? 'xBRIEFInfo' : k)
          : extra[k],
      ),
    root,
  );
}

export {
  crumbs,
  duplicate,
  mentions,
  fields,
  words,
  countAC,
  kids,
  childKey,
  human,
  list,
  txt,
  prop,
  extra,
  newValue,
  typeOf,
  put,
  at,
  nested,
  diff,
  schemaAt,
};
