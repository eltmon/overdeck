// JSON document boundary shared by the local server and both browser hosts.
// Core field definitions extracted from deftai/xBRIEF@56824ed4 (0.6, 0.7, 0.8).
import schemas from './fields.json' with { type: 'json' };
export { schemas };
export const infoKey = (d) => (d?.xBRIEFInfo ? 'xBRIEFInfo' : 'vBRIEFInfo');
export const versionOf = (d) => d?.[infoKey(d)]?.version;
const known = (version) => version === '0.5' || Object.hasOwn(schemas, version ?? '');
// An unknown version is only ever displayed, with the newest rules this package has.
export const schemaFor = (d) =>
  schemas[versionOf(d) === '0.5' ? '0.6' : known(versionOf(d)) ? versionOf(d) : '0.8'];
/** False for a version this package cannot save without risking its data. */
export const canSave = (d) => known(versionOf(d));
export function resolve(root, s) {
  if (!s || typeof s !== 'object') return {};
  if (s.$ref) return resolve(root, root.$defs[s.$ref.split('/').pop()]);
  if (s.allOf)
    return s.allOf
      .map((x) => resolve(root, x))
      .reduce(
        (a, b) => ({
          ...a,
          ...b,
          properties: { ...a.properties, ...b.properties },
          required: [...new Set([...(a.required || []), ...(b.required || [])])],
        }),
        {},
      );
  return s;
}
const record = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
function fail(path, why) {
  throw new Error(path + ' ' + why);
}
function validateValue(root, s, value, path, warnings) {
  if (
    typeof value === 'string' &&
    (/^plan\.references\[\d+\]$/.test(path) ||
      /\.(uris|participants)\[\d+\]$|\.(location|lastModifiedBy|lockedBy|agent)$/.test(path))
  ) {
    warnings.add('Legacy text references preserved.');
    return;
  }
  const rule = resolve(root, s);
  if (rule.const !== undefined && value !== rule.const && !path.endsWith('Info.version'))
    fail(path, 'must be ' + rule.const);
  if (rule.enum && !rule.enum.includes(value)) fail(path, 'must be one of ' + rule.enum.join(', '));
  if (rule.type === 'object') {
    if (!record(value)) fail(path, 'must be an object');
    for (const k of rule.required || [])
      if (!Object.hasOwn(value, k)) {
        if (k === 'type' && path.startsWith('plan.references[')) {
          warnings.add('Reference without a type preserved.');
          continue;
        }
        fail(path + '.' + k, 'is required');
      }
    for (const [k, v] of Object.entries(value)) {
      if (k.startsWith('x-') && !/^x-[a-z0-9-]+\//.test(k))
        warnings.add('Extension names outside the x-name/ form preserved.');
      if (path.startsWith('plan.references[') && k === 'type' && typeof v === 'string' && !v.startsWith('x-')) {
        warnings.add('Legacy reference types preserved.');
        continue;
      }
      const child = Object.hasOwn(rule.properties || {}, k) ? rule.properties[k] : rule.additionalProperties;
      if (record(child)) validateValue(root, child, v, path + '.' + k, warnings);
    }
  } else if (rule.type === 'array') {
    if (!Array.isArray(value) || value.length < rule.minItems || value.length > rule.maxItems)
      fail(path, 'has the wrong list shape');
    value.forEach((child, i) => validateValue(root, rule.items, child, path + '[' + i + ']', warnings));
  } else if (rule.type === 'string') {
    if (typeof value === 'string' && value.length < rule.minLength) fail(path, 'cannot be empty');
    if (typeof value !== 'string' || (rule.pattern && !new RegExp(rule.pattern).test(value)))
      fail(path, 'is not a valid string for this field');
    if (
      rule.format === 'date-time' &&
      (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(value) || Number.isNaN(Date.parse(value)))
    )
      fail(path, 'needs a timestamp with timezone');
  } else if (['integer', 'number'].includes(rule.type)) {
    if (
      !Number.isFinite(value) ||
      value < rule.minimum ||
      value > rule.maximum ||
      (rule.type === 'integer' && !Number.isInteger(value))
    )
      fail(path, 'is outside the allowed numeric range');
  }
}
export function validate(d, original) {
  const version = versionOf(d),
    root = schemaFor(d),
    warnings = new Set();
  if (!record(d) || !(d.xBRIEFInfo || d.vBRIEFInfo))
    throw Error('This file has no xBRIEFInfo header, so it is not an xBRIEF plan.');
  if (typeof version !== 'string' || !(known(version) || /^\d+\.\d+$/.test(version)))
    throw Error('Expected xBRIEF JSON version 0.5, 0.6, 0.7 or 0.8.');
  if (!known(version)) {
    if (original) throw Error('Version ' + version + ' is not supported, so it cannot be saved.');
    warnings.add('Version ' + version + ' is not supported. Read only, shown with the 0.8 rules.');
  }
  if (original && (infoKey(original) !== infoKey(d) || versionOf(original) !== version))
    throw Error('Changing the format requires a separate conversion.');
  if (d.xBRIEFInfo && d.vBRIEFInfo) throw Error('Conflicting document headers.');
  if ('todoList' in d || 'playbook' in d) throw Error('Expected a plan document.');
  if (version === '0.5')
    warnings.add('Legacy 0.5 plan. Using 0.6 compatibility checks and preserving the original format.');
  validateValue(root, root.$defs.xBRIEFInfo, d[infoKey(d)], infoKey(d), warnings);
  validateValue(root, root.$defs.Plan, d.plan, 'plan', warnings);
  const nodes = new Map();
  function walk(items, parent) {
    for (const item of items) {
      if (version === '0.7' && item.items !== undefined)
        validateValue(root, root.$defs.PlanItem.properties.subItems, item.items, 'plan.items.items', warnings);
      if (item.id) {
        if (nodes.has(item.id)) fail(item.id, 'has a duplicate ID');
        nodes.set(item.id, []);
        if (parent?.id && !item.id.startsWith(parent.id + '.'))
          warnings.add('Child IDs that do not start with their parent ID preserved.');
      }
      if (item.items && item.subItems && JSON.stringify(item.items) !== JSON.stringify(item.subItems))
        warnings.add(
          (item.id || item.title) + ' has different items and subItems lists. Showing items and keeping both.',
        );
      const children = item.items ?? item.subItems ?? [];
      if (item.status === 'auto' && (!children.length || !['group', 'milestone', 'epic'].includes(item.type)))
        fail(item.title, 'needs a container with children for auto status');
      walk(children, item);
    }
  }
  walk(d.plan.items);
  for (const { from, to } of d.plan.edges || []) {
    if (!nodes.has(from) || !nodes.has(to)) fail(from + ' → ' + to, 'points to a missing item');
    nodes.get(from).push(to);
  }
  const pending = new Set(),
    seen = new Set();
  function visit(id) {
    if (pending.has(id)) fail(id, 'forms a dependency cycle');
    if (seen.has(id)) return;
    seen.add(id);
    pending.add(id);
    nodes.get(id).forEach(visit);
    pending.delete(id);
  }
  for (const id of nodes.keys()) visit(id);
  return [...warnings];
}

/** The status of an `auto` container, derived from its children (spec 4.5). Null when the rules do not decide it. */
export function rollup(item) {
  const children = item.items ?? item.subItems ?? [];
  const states = children.map((c) => (c.status === 'auto' ? rollup(c) : c.status));
  for (const state of ['running', 'blocked', 'failed']) if (states.includes(state)) return state;
  for (const state of ['completed', 'pending']) if (states.length && states.every((s) => s === state)) return state;
  return null;
}

const idPaths = (doc) => {
  const out = new Map();
  (function walk(items, path) {
    (Array.isArray(items) ? items : []).forEach((item, i) => {
      const where = path + '/' + i;
      if (item?.id) out.set(item.id, where);
      walk(item?.items ?? item?.subItems, where);
    });
  })(doc.plan.items, '');
  return out;
};
/**
 * The links an edit leaves pointing at an ID that no longer exists, and `fix`, which follows a
 * rename or drops links to a removed item. The caller shows them before applying `fix`.
 */
export function brokenLinks(before, after) {
  const old = idPaths(before),
    now = idPaths(after),
    at = new Map([...now].map(([id, where]) => [where, id])),
    lost = new Map();
  for (const [id, where] of old) {
    if (now.has(id)) continue;
    const next = at.get(where);
    lost.set(id, next && !old.has(next) ? next : null);
  }
  const links = [];
  const edges = Array.isArray(after.plan.edges) ? after.plan.edges : [];
  edges.forEach((edge, i) => {
    for (const end of ['from', 'to'])
      if (lost.has(edge?.[end]))
        links.push({ kind: 'edge', index: i, text: edge.from + ' → ' + edge.to, id: edge[end], next: lost.get(edge[end]) });
  });
  const ref = (value) => {
    const id = typeof value === 'string' && value.startsWith('#') ? value.slice(1) : undefined;
    if (!lost.has(id)) return value;
    links.push({ kind: 'reference', text: value, id, next: lost.get(id) });
    return lost.get(id) ? '#' + lost.get(id) : undefined;
  };
  const relink = (item) => {
    const copy = { ...item };
    if ('planRef' in copy) {
      copy.planRef = ref(copy.planRef);
      if (copy.planRef === undefined) delete copy.planRef;
    }
    if (Array.isArray(copy.planRefs)) copy.planRefs = copy.planRefs.map(ref).filter((v) => v !== undefined);
    for (const key of ['items', 'subItems']) if (Array.isArray(copy[key])) copy[key] = copy[key].map(relink);
    return copy;
  };
  const items = after.plan.items.map(relink);
  const follow = (id) => (lost.has(id) ? lost.get(id) : id);
  const fixed = { ...after, plan: { ...after.plan, items } };
  if (Array.isArray(after.plan.edges))
    fixed.plan.edges = edges
      .map((edge) => (lost.has(edge?.from) || lost.has(edge?.to) ? { ...edge, from: follow(edge.from), to: follow(edge.to) } : edge))
      .filter((edge) => edge?.from !== null && edge?.to !== null);
  return { links, fix: () => fixed };
}

// JSON.parse keeps the last of two equal keys, so saving would drop the first one.
function rejectDuplicateKeys(text) {
  const stack = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}[\]]/g)) {
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1).trim());
      if (stack.at(-1)?.has(key)) fail(key, 'appears twice in the same object');
      stack.at(-1)?.add(key);
    }
  }
}

// Compare the decimal token with its JSON round trip before accepting a number.
function decimal(s) {
  const [m, e = '0'] = s.toLowerCase().split('e'),
    [a, b = ''] = m.replace('-', '').split('.');
  let digits = (a + b).replace(/^0+/, '');
  if (!digits) return m.startsWith('-') ? '-0' : '0';
  const body = digits.replace(/0+$/, '');
  return (m.startsWith('-') ? '-' : '') + body + 'e' + (Number(e) - b.length + digits.length - body.length);
}
export function parse(text, original) {
  const d = JSON.parse(text, (k, v, context) => {
    if (
      typeof v === 'number' &&
      (!Number.isFinite(v) ||
        (Number.isInteger(v) && !Number.isSafeInteger(v)) ||
        (context?.source && decimal(context.source) !== decimal(JSON.stringify(v))))
    )
      fail(k, 'cannot be represented without losing precision');
    return v;
  });
  rejectDuplicateKeys(text);
  validate(d, original);
  return d;
}

const NAMED = /(^|[./\\-])[xv]brief\.json$/i;
/** True when a file name alone says the file is an xBRIEF document. */
export const isXbriefName = (name) => NAMED.test(name);
/**
 * What a file holds, from its name and text: `{ plan }` for a valid document, `{ reason }` for a
 * file that claims to be one and is not, and null for any other file.
 */
export function recognize(name, text) {
  const claimed = isXbriefName(name);
  if (!claimed && !(/\.json$/i.test(name) && /"[xv]BRIEFInfo"/.test(text))) return null;
  try {
    return { plan: parse(text) };
  } catch (error) {
    if (!claimed) {
      try {
        const root = JSON.parse(text);
        if (!record(root) || !(root.xBRIEFInfo || root.vBRIEFInfo)) return null;
      } catch {
        return null;
      }
    }
    return { reason: error.message };
  }
}
