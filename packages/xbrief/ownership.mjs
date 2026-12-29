// What the items of a plan own, exclude, review and assume about each other, and whether it fits
// together (PAN-7864). The rules are in docs/XBRIEF.md, "Ownership and shared interfaces".
// Nothing here throws: the viewer also opens plans that other tools wrote.
const LISTS = ['owns', 'excludes', 'reviews'];
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clean = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '');
/** Behaviors and interface names ignore case. The texts of `expects` keep it: `eventId` is not `eventID`. */
const keyOf = (text) => text.toLowerCase();
const isStated = (v) => v !== undefined && !(Array.isArray(v) && v.length === 0);
const listed = (names) => (names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names.at(-1));
const itemsNamed = (ids) => (ids.length === 1 ? 'Item ' : 'Items ') + listed(ids);
const add = (list, value) => list.includes(value) || list.push(value);
const entryIn = (map, name, empty) => {
  const key = keyOf(name);
  if (!map.has(key)) map.set(key, { name, ...empty() });
  return map.get(key);
};

/** The statements of the active items, grouped by behavior and by interface. */
function collect(doc, read) {
  const plan = isObject(doc?.plan) ? doc.plan : {};
  const items = (Array.isArray(plan.items) ? plan.items : [])
    .map((item, index) => ({ item, id: item?.id || '@' + index }))
    .filter(({ item }) => isObject(item));
  const active = items.filter(({ item }) => read(item) !== 'cancelled');
  const behaviors = new Map();
  const interfaces = new Map();
  const checks = [];
  const invalid = [];
  let declared = false;

  /** The well-formed entries of one field. Every other entry becomes an `ownership-invalid` issue. */
  function entries(value, itemIds, field, shape, parse) {
    if (!isStated(value)) return [];
    declared = true;
    const report = (where, wanted) =>
      invalid.push({
        rule: 'ownership-invalid',
        severity: 'error',
        itemIds,
        message: `${itemIds.length ? 'Item ' + itemIds[0] : 'The plan'} has an invalid metadata.${where}: write ${wanted}.`,
      });
    if (!Array.isArray(value)) {
      report(field, 'a list, each entry ' + shape);
      return [];
    }
    return value.flatMap((entry, index) => {
      const parsed = parse(entry);
      if (Object.values(parsed).every(Boolean)) return [parsed];
      report(`${field}[${index}]`, shape);
      return [];
    });
  }

  for (const { item, id } of active) {
    const metadata = isObject(item.metadata) ? item.metadata : {};
    for (const field of LISTS)
      for (const { text } of entries(metadata[field], [id], field, 'a text that is not empty', (v) => ({ text: clean(v) })))
        add(entryIn(behaviors, text, () => ({ owns: [], excludes: [], reviews: [] }))[field], id);
    const shape = '{ "name", "expects" }, both texts that are not empty';
    for (const { name, expects } of entries(metadata.interfaces, [id], 'interfaces', shape, (v) => ({ name: clean(v?.name), expects: clean(v?.expects) }))) {
      const { uses } = entryIn(interfaces, name, () => ({ uses: [] }));
      if (!uses.some((use) => use.id === id && use.expects === expects)) uses.push({ id, expects });
    }
  }
  const metadata = isObject(plan.metadata) ? plan.metadata : {};
  const shape = '{ "interface", "owner", "check" }, all texts that are not empty';
  checks.push(...entries(metadata.integrationChecks, [], 'integrationChecks', shape, (v) => ({
    name: clean(v?.interface),
    owner: clean(v?.owner),
    check: clean(v?.check),
  })));
  return { items, active, behaviors, interfaces, checks, invalid, declared };
}

const usersOf = (shared) => [...new Set(shared?.uses.map(({ id }) => id))];
const disagrees = (shared) => new Set(shared.uses.map(({ expects }) => expects)).size > 1;
const statements = (shared) => shared.uses.map(({ id, expects }) => `${id} expects "${expects}"`).join(', ');

/**
 * Compares the statements of a plan. `read` gives the status of an item; a cancelled item does not count.
 * An item without an ID is named by its position, `@0`, as on the dependency map.
 */
export function checkOwnership(doc, read = (item) => item.status) {
  const { items, active, behaviors, interfaces, checks, invalid, declared } = collect(doc, read);
  const issues = [...invalid];
  const report = (rule, itemIds, message, severity = 'error') =>
    issues.push({ rule, severity, itemIds: items.map(({ id }) => id).filter((id) => itemIds.includes(id)), message });

  for (const { name, owns, excludes, reviews } of behaviors.values()) {
    const others = [...new Set([...excludes, ...reviews])];
    if (owns.length > 1)
      report('owner-duplicate', owns, `${itemsNamed(owns)} own "${name}". Keep it in "owns" of one item, and move it to "excludes" or "reviews" of the others.`);
    if (owns.length === 0)
      report('owner-missing', others, `${itemsNamed(others)} ${others.length === 1 ? 'excludes or reviews' : 'exclude or review'} "${name}", but no active item owns it. Add it to "owns" of the item that builds it.`);
    for (const id of others.filter((other) => owns.includes(other)))
      report('ownership-contradiction', [id], `Item ${id} owns "${name}" and also excludes or reviews it. Keep only one of these statements.`);
  }

  const isItem = (owner) => items.some(({ item }) => item.id === owner);
  for (const [key, shared] of interfaces) {
    const users = usersOf(shared);
    if (disagrees(shared))
      report('interface-conflict', users, users.length === 1
        ? `Item ${users[0]} states different texts for "${shared.name}": ${statements(shared)}. Keep one text.`
        : `${itemsNamed(users)} disagree on "${shared.name}": ${statements(shared)}. Agree on one text and copy it into each item.`);
    if (users.length === 1) {
      report('interface-one-sided', users, `Only item ${users[0]} declares the interface "${shared.name}". Declare it with the same name in the item on the other side, or remove it.`, 'warn');
      continue;
    }
    const owners = checks.filter((check) => keyOf(check.name) === key).map(({ owner }) => owner);
    // An owner that is not an item has its own issue below.
    if (owners.some((owner) => !isItem(owner) || active.some(({ id }) => id === owner))) continue;
    const cancelled = [...new Set(owners)];
    report('integration-owner-missing', [...users, ...cancelled],
      `${itemsNamed(users)} share "${shared.name}", but ${cancelled.length ? `the owner of its integration check, ${listed(cancelled)}, is cancelled` : 'no integration check names an owner'}. `
      + 'Name an active item as "owner" in plan.metadata.integrationChecks.');
  }

  const checked = new Map();
  for (const { name, owner } of checks) entryIn(checked, name, () => ({ owners: [] })).owners.push(owner);
  for (const [key, { name, owners }] of checked) {
    const users = usersOf(interfaces.get(key));
    if (users.length === 0)
      report('integration-interface-unknown', owners, `The integration check of ${listed([...new Set(owners)])} names the interface "${name}", which no active item declares. Correct the name, or declare the interface in the items that share it.`);
    if (owners.length > 1)
      report('integration-owner-duplicate', [...users, ...owners], `The interface "${name}" has ${owners.length} integration checks, owned by ${listed([...new Set(owners)])}. Keep one check with one owner.`);
    for (const owner of new Set(owners))
      if (!isItem(owner))
        report('integration-owner-unknown', users, `The integration check for "${name}"${users.length ? `, shared by ${listed(users)},` : ''} names the owner "${owner}", which is not the ID of a plan item. Set "owner" to the ID of an active item.`);
  }
  return { declared, issues };
}

/**
 * What the brief of one item says about ownership and shared interfaces, or `[]` when the item states nothing.
 * The `Shared interface` line is the same in the brief of every item that has it.
 */
export function itemBoundaryLines(doc, itemId) {
  const { active, behaviors, interfaces, checks } = collect(doc, (item) => item.status);
  if (!active.some(({ id }) => id === itemId)) return [];
  const stated = (field, line) => [...behaviors.values()].filter((behavior) => behavior[field].includes(itemId)).map(line);
  const owner = ({ owns }) => (owns.length ? `owned by ${owns.join(', ')}` : 'no active item owns it');
  const lines = [
    ...stated('owns', ({ name }) => `- You own: ${name}`),
    ...stated('excludes', (behavior) => `- Not yours: ${behavior.name} (${owner(behavior)})`),
    ...stated('reviews', (behavior) => `- Review only: ${behavior.name} (${owner(behavior)}). Check it independently and do not change it.`),
  ];
  for (const [key, shared] of interfaces) {
    const users = usersOf(shared);
    const own = checks.filter((check) => keyOf(check.name) === key);
    if (!users.includes(itemId) && !own.some((check) => check.owner === itemId)) continue;
    lines.push(disagrees(shared)
      ? `- CONFLICT on shared interface "${shared.name}": ${statements(shared)}. Stop and report this before you build it.`
      : `- Shared interface "${shared.name}": ${shared.uses[0].expects}. Used by ${users.join(', ')}.`);
    for (const { owner: id, check } of own) {
      lines.push(`- Integration check for "${shared.name}", owned by ${id}: ${check}`);
      if (id !== itemId) continue;
      const others = users.filter((user) => user !== itemId);
      lines.push(`- You own this integration check. Run it when the work of ${listed(others.length ? others : users)} is integrated.`);
    }
  }
  return lines;
}
