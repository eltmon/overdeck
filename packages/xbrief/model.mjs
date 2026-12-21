// JSON document boundary shared by the local server and both browser hosts.
// Core field definitions extracted from deftai/xBRIEF@56824ed4 (0.6, 0.7, 0.8).
import schemas from './fields.json' with { type: 'json' };
export { schemas };
export const infoKey = (d) => (d?.xBRIEFInfo ? 'xBRIEFInfo' : 'vBRIEFInfo');
export const versionOf = (d) => d?.[infoKey(d)]?.version;
export const schemaFor = (d) => schemas[versionOf(d) === '0.5' ? '0.6' : versionOf(d)];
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
  if (typeof version !== 'string' || (!Object.hasOwn(schemas, version) && version !== '0.5'))
    throw Error('Expected xBRIEF JSON version 0.5, 0.6, 0.7 or 0.8.');
  if (original && (infoKey(original) !== infoKey(d) || versionOf(original) !== version))
    throw Error('Changing the format requires a separate conversion.');
  if (d.xBRIEFInfo && d.vBRIEFInfo) throw Error('Conflicting document headers.');
  if ('todoList' in d || 'playbook' in d) throw Error('Expected a plan document.');
  if (version === '0.5')
    warnings.add('Legacy 0.5 plan. Using 0.6 compatibility checks and preserving the original format.');
  validateValue(root, root.$defs.xBRIEFInfo, d[infoKey(d)], infoKey(d), warnings);
  validateValue(root, root.$defs.Plan, d.plan, 'plan', warnings);
  const nodes = new Map();
  function walk(items) {
    for (const item of items) {
      if (version === '0.7' && item.items !== undefined)
        validateValue(root, root.$defs.PlanItem.properties.subItems, item.items, 'plan.items.items', warnings);
      if (item.id) {
        if (nodes.has(item.id)) fail(item.id, 'has a duplicate ID');
        nodes.set(item.id, []);
      }
      if (item.items && item.subItems && JSON.stringify(item.items) !== JSON.stringify(item.subItems))
        fail(item.title, 'has conflicting child lists');
      const children = item.items ?? item.subItems ?? [];
      if (item.status === 'auto' && (!children.length || !['group', 'milestone', 'epic'].includes(item.type)))
        fail(item.title, 'needs a container with children for auto status');
      walk(children);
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
  validate(d, original);
  return d;
}
