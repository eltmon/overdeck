import schemas from './fields.json';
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
  return copy;
}
function resolve(root, s) {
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
function check(d) {
  const p = d?.plan,
    ids = new Map(),
    notes = [],
    version = (d.xBRIEFInfo || d.vBRIEFInfo)?.version;
  if (!['0.5', '0.6', '0.7', '0.8'].includes(version))
    notes.push('Unknown version. Check the original before exporting.');
  function walk(a) {
    for (const item of list(a)) {
      if (!item || typeof item.title !== 'string' || !item.status) {
        notes.push('Each item needs a title and status.');
        continue;
      }
      if (item.id) {
        if (ids.has(item.id)) notes.push('Duplicate ID ' + item.id);
        ids.set(item.id, []);
      }
      const children = list(item.items ?? item.subItems);
      if (item.status === 'auto' && (!children.length || !['group', 'epic', 'milestone'].includes(item.type)))
        notes.push('Auto requires a container with children.');
      walk(children);
    }
  }
  walk(p?.items);
  for (const e of list(p?.edges)) {
    if (!ids.has(e?.from) || !ids.has(e?.to)) notes.push('Check edge ' + e?.from + ' → ' + e?.to);
    else ids.get(e.from).push(e.to);
  }
  const inPath = new Set(),
    seen = new Set();
  function cycle(k) {
    if (inPath.has(k)) return true;
    if (seen.has(k)) return false;
    seen.add(k);
    inPath.add(k);
    if (ids.get(k).some(cycle)) return true;
    inPath.delete(k);
    return false;
  }
  if ([...ids.keys()].some(cycle)) notes.push('Relationships contain a cycle.');
  return notes;
}
import React, { useState as state, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import {
  FolderOpen,
  Download,
  FileText,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronLeft,
  X,
  Plus,
  Search,
  GitFork,
  GitBranch,
  BookOpen,
  Layers,
  SquarePen,
  ArrowUpRight,
  FileJson2,
  Paperclip,
  ClipboardCheck,
  Terminal,
  Network,
  CalendarDays,
  SlidersHorizontal,
  CircleDashed,
  Code2,
  Link2,
  History,
  Tags,
  Users,
  PanelLeft,
  ArrowDown,
  Undo2,
  Info,
  ShieldCheck,
  Milestone,
  FileCode2,
  ListChecks,
  ArrowLeft,
  Filter,
  Save,
  Boxes,
  Dot,
  AlignLeft,
  ArrowRight,
  Route,
  Clock,
  Braces,
  CircleDot,
  Settings2,
  Menu,
  SquareArrowOutUpRight,
  ArrowUp,
  ArrowDownToLine,
} from 'lucide-react';
import {
  DagRenderer,
  layoutDag,
} from '../../../../../src/dashboard/frontend/src/components/xbrief/DagRenderer.tsx';
import example from '../../../../../.pan/specs/2026-12-05-PAN-6039-browser-p3-browser-chrome-tabs-omnibox-history-navigation-find-zoom-viewport-menus-downloads-pip.xbrief.json';
const list = (v) => (Array.isArray(v) ? v : []),
  txt = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const words = (s) => s.split(' ').filter(Boolean),
  join = (a) => a.filter(Boolean).join(' · ');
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
  links: 'planRef planRefs uris tags',
  scope: 'files_scope files_scope_confidence',
  tests: 'verify_commands expected_outputs requiresInspection inspectionDepth',
  work: 'kind difficulty readiness phase issueLabel requiresSynthesis parallelSafeReason foundationFor',
  requirements: 'traces',
  about: 'title id status author tags reviewers timezone',
  revision: 'uid sequence created updated agent lastModifiedBy changeLog fork',
  refs: 'references uris',
  decisions: 'autoDecisions',
  policy: 'canonicalFilename promotionIntent docsJustification sizeJustification tiered_execution',
};
const arr = { type: 'array', items: { type: 'string' } },
  choices = (str) => ({ enum: words(str) });
const extra = {
  inspectionPolicy: choices('auto never fast deep'),
  repo: {},
  autoDecisions: {
    type: 'array',
    items: { type: 'object', properties: { summary: {}, rationale: {} }, required: ['summary'] },
  },
  traces: arr,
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
const infoKey = (d) => (d.xBRIEFInfo ? 'xBRIEFInfo' : 'vBRIEFInfo');
function editControl({ data, schema, on, root, label, path = [], options, ids, top = false }) {
  const typ = typeOf(schema, data),
    isList = Array.isArray(data);
  const [adding, add] = state(false),
    [key, setKey] = state(''),
    [type, as] = state('string');
  const opts =
    options ||
    Object.keys({
      ...schema.properties,
      ...(path.at(-1) === 'narrative' ? root.$defs.Plan.properties.narratives.properties : {}),
      ...(['xBRIEFInfo', 'vBRIEFInfo'].includes(path.at(-1)) ? { inspectionPolicy: 1 } : {}),
    });
  const keys = options ? opts.filter((k) => Object.hasOwn(data, k)) : Object.keys(data || {});
  const missing = opts.filter((k) => k !== 'x-extension' && !Object.hasOwn(data || {}, k));
  const spec = (k) => resolve(root, nested(prop(schema, k)) ? prop(schema, k) : extra[k]);
  const set = (k, v) => on(put(data, [k], v));
  const selectType = (
    <select aria-label="Value type" value={type} onChange={(e) => as(e.target.value)}>
      {words('string boolean number array object null').map((k) => (
        <option key={k}>{k}</option>
      ))}
    </select>
  );
  function insert(k, s) {
    if (k && !Object.hasOwn(data, k)) {
      set(k, newValue(root, s));
      setKey('');
      add(false);
    }
  }
  if (!nested(data)) {
    const select = schema.enum || (typ === 'boolean' ? ['true', 'false'] : null);
    const edge = ['from', 'to'].includes(label) && path.includes('edges');
    return (
      <label className="input">
        <span>{human(label)}</span>
        {select || edge ? (
          <select
            aria-label={human(label)}
            value={String(data)}
            onChange={(e) => on(typ === 'boolean' ? e.target.value === 'true' : e.target.value)}
          >
            {[...new Set([...(select || ids), String(data)])].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        ) : typ === 'null' ? (
          <button onClick={() => on('')}>Null · Set a value</button>
        ) : typ === 'number' ? (
          <input type="number" value={data} step="any" onChange={(e) => on(+e.target.value)} />
        ) : (
          <textarea
            aria-label={human(label)}
            value={data}
            rows={Math.min(9, Math.max(1, Math.ceil(data.length / 54)))}
            onChange={(e) => on(e.target.value)}
          />
        )}
      </label>
    );
  }
  const objectBody = (
    <>
      {keys.map((k, i) => {
        const v = data[k],
          required = !isList && schema.required?.includes(k),
          name = isList ? v?.title || v?.summary || v?.name || v?.uri || 'Entry ' + (i + 1) : k;
        return (
          <div key={k} className="formrow">
            <Control
              root={root}
              label={name}
              path={[...path, k]}
              data={v}
              schema={spec(k)}
              on={(v) => set(k, v)}
              ids={ids}
            />
            <div className="ops">
              {isList && i > 0 && (
                <button
                  title="Move up"
                  onClick={() => {
                    const a = data.slice();
                    a.splice(i - 1, 0, ...a.splice(i, 1));
                    on(a);
                  }}
                >
                  <ArrowUp />
                </button>
              )}
              {!required && (
                <button
                  aria-label={'Remove ' + name}
                  title={'Remove ' + name}
                  onClick={() => set(k, undefined)}
                >
                  <X />
                </button>
              )}
            </div>
          </div>
        );
      })}
      {isList ? (
        <div className="addfield">
          {!schema.items && selectType}
          <button onClick={() => insert(String(data.length), schema.items || { type })}>
            <Plus />
            Add entry
          </button>
        </div>
      ) : (
        <>
          {!!missing.length && (
            <div className="addfield">
              {missing.map((k) => (
                <button key={k} onClick={() => insert(k, spec(k))}>
                  <Plus />
                  {human(k)}
                </button>
              ))}
            </div>
          )}
          {(!options || options.includes('x-extension')) &&
            (adding ? (
              <div className="addfield">
                <input
                  aria-label="Field name"
                  placeholder="Field name"
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                />
                {selectType}
                <button onClick={() => insert(key, { type })} disabled={!key || Object.hasOwn(data, key)}>
                  Add
                </button>
              </div>
            ) : (
              <button className="minor" onClick={() => add(true)}>
                <Plus />
                Custom field
              </button>
            ))}
        </>
      )}
    </>
  );
  return top ? (
    objectBody
  ) : (
    <details className="nested" open={!keys.length || undefined}>
      <summary>
        {human(label)} <small>{keys.length}</small>
      </summary>
      {objectBody}
    </details>
  );
}
const Control = editControl;
const iconFor = { completed: CheckCircle2, running: CircleDot };
function Mark({ s }) {
  const I = iconFor[s] || CircleDashed;
  return <I className={'mark ' + s} />;
}
function Fold({ icon: Icon, title, n, children, initial = false, action }) {
  return (
    <details className="fold" open={initial || undefined}>
      <summary>
        <Icon />
        {title}
        {n != null && <span className="count">{n}</span>}
        <b />
        <ChevronDown className="toggle" />
      </summary>
      <div className="inside">
        {children}
        {action}
      </div>
    </details>
  );
}
function Data({ v, only }) {
  if (!nested(v)) return <span className="value">{v === '' ? '(empty)' : String(v)}</span>;
  const keys = only ? only.filter((k) => Object.hasOwn(v, k)) : Object.keys(v);
  return keys.length ? (
    <dl>
      {keys.map((k) => (
        <div key={k}>
          <dt>{Array.isArray(v) ? Number(k) + 1 : human(k)}</dt>
          <dd>
            {nested(v[k]) ? (
              <details>
                <summary>
                  {String(v[k]?.title ?? v[k]?.summary ?? v[k]?.name ?? Object.keys(v[k]).length + ' entries')}
                </summary>
                <Data v={v[k]} />
              </details>
            ) : (
              <Data v={v[k]} />
            )}
          </dd>
        </div>
      ))}
    </dl>
  ) : (
    <p className="empty">No entries yet.</p>
  );
}
function valid(d) {
  if (!d?.[infoKey(d)] || typeof d.plan?.title !== 'string' || !d.plan?.status || !Array.isArray(d.plan.items))
    throw Error('This file needs a plan title, status and an item list.');
  const errors = check(d);
  if (errors.length) throw Error(errors[0]);
}
function Editor({ doc, config: c, save, close }) {
  const root = schemas[doc[infoKey(doc)].version] || schemas['0.8'];
  const [draft, write] = state(c.seed ?? doc),
    [raw, code] = state(txt(doc)),
    [error, warn] = state(''),
    [review, show] = state(!!c.diff);
  const dialog = useRef(null),
    body = useRef(null);
  useEffect(() => {
    dialog.current.showModal();
  }, []);
  const ids = [];
  function walk(t) {
    if (t.id) ids.push(t.id);
    kids(t).forEach(walk);
  }
  doc.plan.items.forEach(walk);
  function submit() {
    try {
      let obj = c.raw ? JSON.parse(raw) : draft;
      valid(obj);
      save(obj);
      close();
    } catch (e) {
      warn(e.message);
    }
  }
  const changes = diff(c.diff || doc, draft);
  return (
    <dialog ref={dialog} onCancel={close}>
      <div className="dialogtop">
        <h2>{review ? 'Review changes' : c.title}</h2>
        <b />
        <button aria-label="Close" onClick={close}>
          <X />
        </button>
      </div>
      <div className="scroll" ref={body}>
        {review ? (
          changes.length ? (
            changes.map(({ name, a, b }, i) => (
              <section key={i} className="change">
                <strong>{name}</strong>
                {a !== undefined && <pre className="del">− {txt(a)}</pre>}
                {b !== undefined && <pre className="new">+ {txt(b)}</pre>}
              </section>
            ))
          ) : (
            <p>No edits to review.</p>
          )
        ) : c.raw ? (
          <textarea
            aria-label="Document source"
            className="raw"
            value={raw}
            onChange={(e) => code(e.target.value)}
          />
        ) : (
          c.parts.map(([path, keys, label], index) => {
            const schema = schemaAt(root, path);
            const opts = typeof keys === 'string' ? words(keys) : keys;
            return (
              <section key={index}>
                {label && <h3>{label}</h3>}
                <Control
                  top
                  data={at(draft, path) ?? (schema.type === 'array' ? [] : {})}
                  path={path}
                  root={root}
                  schema={schema}
                  options={opts}
                  ids={ids}
                  on={(v) => write(put(draft, path, v))}
                />
              </section>
            );
          })
        )}
      </div>
      {error && <div role="alert">{error}</div>}
      <footer>
        {c.diff ? (
          <>
            <button onClick={c.reset}>
              <Undo2 />
              Reset draft
            </button>
            <b />
            <button className="primary" onClick={close}>
              Done
            </button>
          </>
        ) : (
          <>
            {!c.raw && (
              <button
                onClick={() => {
                  show(!review);
                  body.current.scrollTop = 0;
                }}
              >
                {review ? 'Back to edit' : 'Preview diff'}
              </button>
            )}
            <b />
            <button onClick={close}>Cancel</button>
            <button className="primary" onClick={submit}>
              <Check />
              Apply changes
            </button>
          </>
        )}
      </footer>
    </dialog>
  );
}
function App() {
  const [doc, set] = state(example),
    [base, load] = state(example),
    [page, view] = state('item'),
    [path, select] = state(['plan', 'items', '26']),
    [q, query] = state(''),
    [filter, filterBy] = state(''),
    [config, edit] = state(null),
    [drawer, menu] = state(false),
    [zoom, scale] = state(1),
    [notice, msg] = state(''),
    [filename, file] = state('pan-6039.xbrief.json');
  const main = useRef(null),
    rail = useRef(null),
    input = useRef(null),
    search = useRef(null);
  const p = doc.plan,
    items = p.items,
    edges = list(p.edges),
    ip = ['plan'],
    hp = [infoKey(doc)],
    uid = doc[hp[0]],
    t = at(doc, path),
    md = t?.metadata || {},
    mp = [...path, 'metadata'],
    idx = +path[2],
    modified = doc !== base && diff(base, doc).length > 0;
  const index = new Map();
  function add(item, path) {
    if (item.id) index.set(item.id, path);
    kids(item).forEach((v, i) => add(v, [...path, childKey(item), String(i)]));
  }
  items.forEach((v, i) => add(v, [...ip, 'items', String(i)]));
  useEffect(() => {
    if (page !== 'map') return;
    const nodes = Array.from(document.querySelectorAll('[data-node-id]'));
    const paths = Array.from(document.querySelectorAll('.diagram .stroke-muted-foreground path'));
    const deps = edges.filter(
      (e) => e.type === 'blocks' && items.some((x) => x.id === e.from) && items.some((x) => x.id === e.to),
    );
    const current = items[idx]?.id;
    const highlight = (id) => {
      let nbr = new Set();
      paths.forEach((el, i) => {
        const edge = deps[i],
          hit = edge.from === id || edge.to === id;
        el.classList.toggle('lit', hit);
        if (hit) {
          nbr.add(edge.to);
          nbr.add(edge.from);
        }
      });
      for (const el of nodes) {
        el.classList.toggle('focus', el.dataset.nodeId === id);
        el.classList.toggle('near', nbr.has(el.dataset.nodeId));
      }
    };
    for (const el of nodes) {
      el.setAttribute('tabindex', '0');
      el.setAttribute('role', 'button');
      el.setAttribute('aria-label', el.querySelector('title')?.textContent || el.dataset.nodeId);
      el.onmouseenter = el.onfocus = () => highlight(el.dataset.nodeId);
      el.onmouseleave = el.onblur = () => highlight(current);
      el.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        }
      };
    }
    highlight(current);
    const focus = nodes.find((el) => el.dataset.nodeId === current) || nodes[0];
    if (focus) {
      const container = focus.closest('.graph');
      const rect = focus.getBoundingClientRect(),
        box = container.getBoundingClientRect();
      container.scrollBy(
        rect.x - box.x + rect.width / 2 - box.width / 2,
        rect.y - box.y + rect.height / 2 - box.height / 2,
      );
    }
  }, [page, idx, zoom, doc]);
  const prev = edges.filter((e) => e.to === t?.id),
    next = edges.filter((e) => e.from === t?.id);
  function go(where, pa = path) {
    select(pa);
    view(where);
    menu(false);
    main.current?.scrollTo(0, 0);
    rail.current?.scrollTo(0, 0);
  }
  const jump = (i) => go('item', ['plan', 'items', String(i)]);
  const target = (id) => {
    if (index.has(id)) go('item', index.get(id));
  };
  useEffect(() => {
    if (!q && page === 'item') document.querySelector('.item.selected')?.scrollIntoView({ block: 'center' });
  }, [idx, page, drawer, filter]);
  useEffect(() => {
    function keys(e) {
      if (config || e.target.closest('input,textarea,select')) return;
      if (e.key === '/') {
        e.preventDefault();
        menu(true);
        search.current.focus();
      }
      if (e.key === 'Escape') menu(false);
    }
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  });
  function apply(d) {
    set(d);
    if (!at(d, path)) go('plan', ['plan', 'items', '0']);
  }
  async function open(f) {
    if (!f || (modified && !confirm('Replace the current draft?'))) return;
    try {
      const d = JSON.parse(await f.text(), (k, v) => {
        if (typeof v === 'number' && (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))))
          throw Error('The preview cannot store that number safely.');
        return v;
      });
      valid(d);
      file(f.name);
      load(d);
      set(d);
      query('');
      filterBy('');
      go('plan', ['plan', 'items', '0']);
      msg('');
    } catch (e) {
      msg(e.message);
    }
  }
  function download() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2) + '\n'], { type: 'application/json' }));
    a.download = filename.replace(/(\.xbrief)?\.json$/i, '') + '-copy.xbrief.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  function pen(title, parts, text = '', seed) {
    return (
      <button
        className={text ? 'edit' : 'pen'}
        aria-label={'Edit ' + title}
        title={'Edit ' + title}
        onClick={() => edit({ title: 'Edit ' + title, parts, seed })}
      >
        <SquarePen />
        {text}
      </button>
    );
  }
  function group(title, icon, pa, group, keys = words(fields[group]), forced = false) {
    const v = at(doc, pa) || {},
      has = keys.some((k) => Object.hasOwn(v, k));
    return (
      <Fold
        title={title}
        icon={icon}
        action={pen(title, [[pa, keys]], has ? 'Edit ' + title.toLowerCase() : 'Add ' + title.toLowerCase())}
      >
        {has && <Data v={v} only={keys} />}
      </Fold>
    );
  }
  function custom(label, pa, exclude) {
    const v = at(doc, pa) || {},
      keys = Object.keys(v).filter((k) => !words(exclude).includes(k));
    return (
      <Fold
        title={label}
        icon={Braces}
        n={keys.length}
        action={
          <button
            className="edit"
            onClick={() => edit({ title: label, parts: [[pa, [...keys, 'x-extension']]] })}
          >
            <Plus />
            Edit extensions
          </button>
        }
      >
        {keys.length > 0 && <Data v={v} only={keys} />}
      </Fold>
    );
  }
  function drawRows(es, incoming) {
    return es.map((e, j) => {
      const id = incoming ? e.from : e.to,
        atIndex = String(edges.indexOf(e));
      return (
        <div className="branch" key={j}>
          <button title={at(doc, index.get(id) || [])?.title || id} onClick={() => target(id)}>
            <span className="pin" />
            <span>
              {id}
              {e.type !== 'blocks' && <small> · {e.type}</small>}
            </span>
            <ChevronRight />
          </button>
          {pen('relationship ' + id, [[['plan', 'edges', atIndex]]])}
        </div>
      );
    });
  }
  const types = [...new Set(items.map((i) => i.metadata?.kind).filter(Boolean))];
  const shown = items.filter(
    (i) =>
      (!filter || i.metadata?.kind === filter) &&
      (!q || JSON.stringify(i).toLowerCase().includes(q.toLowerCase())),
  );
  const summaryTitle = base === example && p.title === example.plan.title ? 'Browser chrome' : p.title;
  const selected = page === 'item' && t;
  const ticket = String(p.id || '').toUpperCase();
  const nav = (name, label, Icon, n) => (
    <button className={'nav ' + (page === name ? 'on' : '')} onClick={() => go(name)}>
      <Icon />
      {label}
      <b />
      {n != null && <small>{n}</small>}
    </button>
  );
  const act = t?.narrative || {},
    ac = kids(t).filter((c) => c.metadata?.kind === 'acceptance_criterion');
  function criterion(a) {
    const child = [...path, childKey(t), String(kids(t).indexOf(a))];
    return (
      <div className="criterion" key={child.join('.')}>
        <button className="criterionMain" onClick={() => go('item', child)}>
          <Mark s={a.status} />
          <span>{a.title}</span>
        </button>
        {pen('criterion ' + (ac.indexOf(a) + 1), [
          [child, 'title status id'],
          [[...child, 'metadata'], 'kind'],
        ])}
      </div>
    );
  }
  function newItem(parent, criterion = false) {
    const key = childKey(parent),
      pos = kids(parent).length,
      pa = parent === p ? ip : path,
      where = [...pa, key];
    const draft = put(doc, where, [
      ...kids(parent),
      { title: '', status: 'pending', ...(criterion ? { metadata: { kind: 'acceptance_criterion' } } : {}) },
    ]);
    edit({
      title: criterion ? 'Add criterion' : 'Add work item',
      seed: draft,
      parts: [[[...where, String(pos)], 'title status id type']],
    });
  }
  function plan() {
    return (
      <>
        <h1>{p.title}</h1>
        <div className="meta">
          {items.length} work items · {countAC(p)} criteria · {edges.length} relationships
        </div>
        {Object.entries(p.narratives || {}).map(([k, v]) => (
          <section key={k}>
            <h2>
              {human(k)}
              {pen(k, [[['plan', 'narratives'], [k]]])}
            </h2>
            <p>{txt(v)}</p>
          </section>
        ))}
        {pen('plan narratives', [[['plan', 'narratives']]], 'Manage narratives')}
        <div className="folds">
          <Fold
            title="References"
            n={list(p.references).length + list(p.uris).length}
            icon={Link2}
            initial
            action={pen('references', [[ip, fields.refs]], 'Edit references')}
          >
            {[...list(p.references), ...list(p.uris)].map((r, i) => (
              <p key={i}>
                <strong>{r.label || r.title || r.type}</strong> {r.uri || txt(r)}
              </p>
            ))}
          </Fold>
          {group('Revision history', History, ip, 'revision')}
          {group('Planning policy', SlidersHorizontal, ['plan', 'metadata'], 'policy')}
          {custom('Plan metadata', ['plan', 'metadata'], fields.policy)}
          {custom(
            'Plan extensions',
            ip,
            [fields.about, fields.revision, fields.refs, 'items narratives edges autoDecisions metadata'].join(
              ' ',
            ),
          )}
        </div>
      </>
    );
  }
  function scope() {
    return (
      <div className="folds">
        <Fold
          title="Files in scope"
          n={list(md.files_scope).length}
          icon={FileCode2}
          action={pen('file scope', [[mp, fields.scope]], 'Edit file scope')}
        >
          {md.files_scope_confidence && <small>Confidence · {md.files_scope_confidence}</small>}
          {list(md.files_scope).map((v, i) => (
            <pre key={i}>{v}</pre>
          ))}
        </Fold>
        <Fold
          title="Verification"
          icon={Terminal}
          n={list(md.verify_commands).length}
          action={pen('verification', [[mp, fields.tests]], 'Edit verification')}
        >
          <h3>Commands</h3>
          {list(md.verify_commands).map((v, i) => (
            <pre key={i}>{v}</pre>
          ))}
          <h3>Expected results</h3>
          {list(md.expected_outputs).map((v, i) => (
            <p key={i}>{v}</p>
          ))}
          <Data v={md} only={['requiresInspection', 'inspectionDepth']} />
        </Fold>
        <Fold
          title="Requirements"
          icon={ClipboardCheck}
          n={list(md.traces).length}
          action={pen('requirements', [[mp, fields.requirements]], 'Edit traces')}
        >
          <div className="tags">
            {list(md.traces).map((k) => (
              <code key={k}>{k}</code>
            ))}
          </div>
        </Fold>
        {group('Related plans & links', Link2, path, 'links')}
        {group('Revision & locks', History, path, 'provenance')}
        {custom(
          'Work item metadata',
          mp,
          [fields.work, fields.scope, fields.tests, fields.requirements].join(' '),
        )}
        {custom(
          'Item extensions',
          path,
          [
            fields.title,
            fields.props,
            fields.timing,
            fields.people,
            fields.links,
            fields.provenance,
            childKey(t),
            'metadata narrative',
          ].join(' '),
        )}
      </div>
    );
  }
  function item() {
    return (
      <>
        <div className="context">
          {path.length > 3 && (
            <button onClick={() => go('item', path.slice(0, -2))}>
              <ArrowLeft />
              Parent
            </button>
          )}
          <code>{t.id || 'Item ' + (idx + 1)}</code>
          <span className="state">
            <Mark s={t.status} />
            {human(t.status)}
          </span>
          <b />
          {pen(
            'item',
            [
              [path, fields.title],
              [path, fields.props],
            ],
            'Edit item',
          )}
        </div>
        <h1>{t.title}</h1>
        <button className="mobileDetail" onClick={() => rail.current.scrollIntoView({ block: 'start' })}>
          <GitBranch />
          Work details & dependencies ({prev.length + next.length})<ArrowDown />
        </button>
        {t.summary && <p>{t.summary}</p>}
        {Object.entries(act).map(([k, v]) => (
          <section className="action" key={k}>
            <h2>
              {human(k)}
              {pen(k, [[[...path, 'narrative'], [k]]])}
              <b />
              {k === Object.keys(act)[0] && (
                <button
                  title="Manage narratives"
                  aria-label="Manage narratives"
                  onClick={() => edit({ title: 'Item narratives', parts: [[[...path, 'narrative']]] })}
                >
                  <Plus />
                </button>
              )}
            </h2>
            <p>{txt(v)}</p>
          </section>
        ))}
        {!Object.keys(act).length &&
          pen(
            'narrative',
            [[[...path, 'narrative'], 'Action Overview Source Confidence x-extension']],
            'Add narrative',
          )}
        <section className="criteria">
          <h2>
            Acceptance criteria <span className="count">{ac.length}</span>
            <b />
            <button aria-label="Add criterion" onClick={() => newItem(t, true)}>
              <Plus />
            </button>
          </h2>
          {ac.map(criterion)}
        </section>
        {kids(t).length > ac.length && (
          <section>
            <h2>Child items</h2>
            {kids(t).map(
              (a, i) =>
                !ac.includes(a) && (
                  <button
                    className="rowlink"
                    key={i}
                    onClick={() => go('item', [...path, childKey(t), String(i)])}
                  >
                    <Mark s={a.status} />
                    {a.title}
                    <b />
                    <ChevronRight />
                  </button>
                ),
            )}
          </section>
        )}
        <div className="childtools">
          <button onClick={() => newItem(t)}>
            <Plus />
            Add child item
          </button>
          {kids(t).length > 0 && pen('child items', [[[...path, childKey(t)]]], 'Organize children')}
        </div>
        {scope()}
      </>
    );
  }
  function asideItem() {
    return (
      <>
        <h2>
          Work details
          <b />
          <button
            className="mobileDetail"
            aria-label="Back to item"
            onClick={() => main.current.scrollTo(0, 0)}
          >
            <ArrowUp />
          </button>
          {pen('work details', [
            [path, fields.props],
            [mp, fields.work],
          ])}
        </h2>
        <div className="facts">
          {[
            ['Kind', md.kind || t.type],
            ['Priority', t.priority],
            ['Difficulty', md.difficulty],
            ['Readiness', md.readiness],
            ['Progress', t.percentComplete != null ? t.percentComplete + '%' : null],
            ['Repository', t.repo],
            ['Phase', md.phase],
          ].map(
            ([k, v]) =>
              v != null && (
                <div key={k}>
                  <span>{k}</span>
                  <strong>
                    {k === 'Priority' && (
                      <i className={'bars ' + v}>
                        <i />
                        <i />
                        <i />
                      </i>
                    )}
                    {human(v)}
                  </strong>
                </div>
              ),
          )}
        </div>
        <div className="links">
          <h2>
            Dependencies
            <b />
            <button
              aria-label="Add relationship"
              disabled={!t.id}
              onClick={() => {
                const pa = ['plan', 'edges'];
                edit({
                  title: 'Add relationship',
                  parts: [[[...pa, String(edges.length)]]],
                  seed: put(doc, pa, [...edges, { from: t.id, to: '', type: 'blocks' }]),
                });
              }}
            >
              <Plus />
            </button>
          </h2>
          <div className="cap">
            {prev.every((e) => e.type === 'blocks') ? 'Depends on' : 'Incoming'} <small>{prev.length}</small>
          </div>
          <div className="tree above">{drawRows(prev, true)}</div>
          <div className="self">
            <CircleDot />
            {t.id || 'This item'}
          </div>
          <div className="tree below">{drawRows(next, false)}</div>
          <div className="cap">
            {next.every((e) => e.type === 'blocks') ? 'Unlocks' : 'Outgoing'} <small>{next.length}</small>
          </div>
          <button className="more" onClick={() => go('map')}>
            Open full map <ArrowUpRight />
          </button>
        </div>
        {group('Schedule & location', CalendarDays, path, 'timing')}
        {group('People & comments', Users, path, 'people')}
        {group('Execution rules', Settings2, mp, 'work')}
      </>
    );
  }
  const dag = items.map((v, i) => ({
      id: v.id ?? '@' + i,
      title: v.title,
      assignee: v.id && v.id.length < 20 ? v.id : undefined,
      status: { completed: 'done', running: 'in-progress', blocked: 'blocked' }[v.status] || 'waiting',
    })),
    blocks = edges.filter(
      (e) => e.type === 'blocks' && dag.some((n) => n.id === e.to) && dag.some((n) => n.id === e.from),
    );
  return (
    <>
      <header>
        <button className="hamb" aria-label="Show outline" onClick={() => menu(true)}>
          <PanelLeft />
        </button>
        <div className="brand">
          <Layers />
          xBRIEF
        </div>
        <button className="doc" onClick={() => go('plan')} title={p.title}>
          {ticket && <span>{ticket}</span>}
          {summaryTitle}
        </button>
        <b />
        {base === example && (
          <span className="snapshot">
            <History />
            Snapshot · Dec 6, 2026
          </span>
        )}
        {modified && (
          <button
            className="changes"
            onClick={() =>
              edit({
                diff: base,
                reset: () => {
                  apply(base);
                  edit(null);
                },
              })
            }
          >
            Review edits
          </button>
        )}
        <input
          ref={input}
          type="file"
          hidden
          accept=".json"
          onChange={(e) => {
            open(e.target.files[0]);
            e.target.value = '';
          }}
        />
        <button className="file" aria-label="Open file" onClick={() => input.current.click()}>
          <FolderOpen />
          <span>Open file</span>
        </button>
        <button className="export" aria-label="Export copy" onClick={download}>
          <Download />
          <span>Export copy</span>
        </button>
      </header>
      {notice && (
        <div role="alert">
          {notice}
          <button onClick={() => msg('')}>
            <X />
          </button>
        </div>
      )}
      <div className={'shell ' + (drawer ? 'drawer' : '')}>
        {drawer && <button className="scrim" onClick={() => menu(false)} aria-label="Close outline" />}
        <nav>
          <div className="toplinks">
            {nav('plan', 'Plan overview', BookOpen)}
            {nav('decisions', 'Decisions', Milestone, list(p.autoDecisions).length)}
            {nav('map', 'Dependency map', Network, edges.length)}
          </div>
          <div className="listhead">
            <h2>
              Work items <span className="count">{items.length}</span>
              <b />
              <button aria-label="Add work item" onClick={() => newItem(p)}>
                <Plus />
              </button>
            </h2>
            <div className="search">
              <Search />
              <input
                ref={search}
                type="search"
                aria-label="Search work items"
                value={q}
                placeholder="Search work items"
                onChange={(e) => query(e.target.value)}
              />
              {!q && <kbd>/</kbd>}
              <label className={filter ? 'filtered' : ''}>
                <SlidersHorizontal />
                <select aria-label="Filter by kind" value={filter} onChange={(e) => filterBy(e.target.value)}>
                  <option value="">All kinds</option>
                  {types.map((k) => (
                    <option key={k}>{k}</option>
                  ))}
                </select>
              </label>
            </div>
            {(q || filter) && (
              <button
                className="clear"
                onClick={() => {
                  filterBy('');
                  query('');
                }}
              >
                {shown.length} matches {filter} · Clear <X />
              </button>
            )}
          </div>
          <div className="list">
            {shown.map((i) => (
              <button
                key={items.indexOf(i)}
                onClick={() => jump(items.indexOf(i))}
                className={'item ' + (selected && idx === items.indexOf(i) ? 'selected' : '')}
                title={i.title}
              >
                <span className="num">{String(items.indexOf(i) + 1).padStart(2, '0')}</span>
                <span>
                  <strong>{i.id || i.type || 'Work item'}</strong>
                  <span>{i.title}</span>
                </span>
              </button>
            ))}
          </div>
          <button className="source" onClick={() => edit({ title: 'Document source', raw: true })}>
            <FileJson2 />
            Document source
            <b />v{uid.version}
          </button>
        </nav>
        <div className="stage">
          <div className="crumb">
            <button onClick={() => go('plan')}>{summaryTitle}</button>
            <ChevronRight />
            {selected
              ? 'Work item ' + (idx + 1) + ' of ' + items.length
              : page === 'map'
                ? 'Dependency map'
                : page === 'decisions'
                  ? 'Decisions'
                  : 'Plan overview'}
            <b />
            {selected && (
              <>
                <button aria-label="Previous item" onClick={() => jump(idx - 1)} disabled={!idx}>
                  <ChevronLeft />
                </button>
                <button
                  aria-label="Next item"
                  onClick={() => jump(idx + 1)}
                  disabled={idx === items.length - 1}
                >
                  <ChevronRight />
                </button>
              </>
            )}
            {page === 'map' && (
              <select aria-label="Zoom" value={zoom} onChange={(e) => scale(+e.target.value)}>
                {[0.22, 0.4, 0.72, 1, 1.35].map((z) => (
                  <option key={z} value={z}>
                    {Math.round(z * 100)}%
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className={'body ' + (page === 'map' ? 'mapping' : '')} ref={main}>
            {page === 'map' ? (
              <div className="mapwrap">
                <h1>Dependency map</h1>
                <p>
                  {items.length} work items · {blocks.length} blocking relationships. Select a node to open its
                  work item.
                </p>
                <div className="graph">
                  <div
                    className="diagram"
                    style={{ width: Math.max(450, layoutDag(dag, blocks).width * zoom) }}
                  >
                    <DagRenderer
                      nodes={dag}
                      edges={blocks}
                      showLegend={false}
                      onNodeClick={(id) => (id.startsWith('@') ? jump(+id.slice(1)) : target(id))}
                    />
                  </div>
                </div>
                <Fold
                  title="Relationships"
                  icon={Network}
                  n={edges.length}
                  action={pen('relationships', [[['plan', 'edges']]], 'Manage relationships')}
                >
                  {edges.map((e, i) => (
                    <div key={i} className="context">
                      <button onClick={() => target(e.from)}>{e.from}</button>
                      {e.type}
                      <button onClick={() => target(e.to)}>{e.to}</button>
                      {pen('edge ' + (i + 1), [[['plan', 'edges', String(i)]]])}
                    </div>
                  ))}
                </Fold>
              </div>
            ) : (
              <>
                <main key={page + path.join('/')}>
                  <div className="paper">
                    {selected ? (
                      item()
                    ) : page === 'decisions' ? (
                      <>
                        <h1>Decisions</h1>
                        {list(p.autoDecisions).map((v, i) => (
                          <section key={i}>
                            <h2>
                              {v.summary}
                              {pen('decision ' + (i + 1), [[['plan', 'autoDecisions', String(i)]]])}
                            </h2>
                            <p>{v.rationale}</p>
                          </section>
                        ))}
                        {pen('decisions', [[ip, fields.decisions]], 'Manage decisions')}
                      </>
                    ) : (
                      plan()
                    )}
                  </div>
                </main>
                <aside ref={rail} key={'side' + page + path.join('/')}>
                  {selected ? (
                    asideItem()
                  ) : (
                    <>
                      <h2>
                        Plan details
                        <b />
                        {pen('plan details', [[ip, fields.about]])}
                      </h2>
                      <Data v={p} only={words(fields.about).filter((k) => k !== 'title')} />
                      <h2>
                        Document
                        <b />
                        {pen('document information', [[hp]])}
                      </h2>
                      <Data v={uid} />
                      {custom('Document extensions', [], hp[0] + ' plan')}
                      <button
                        className="edit"
                        onClick={() => edit({ title: 'Organize work items', parts: [[['plan', 'items']]] })}
                      >
                        <ListChecks />
                        Organize work items
                      </button>
                    </>
                  )}
                </aside>
              </>
            )}
          </div>
        </div>
      </div>
      {config && <Editor doc={doc} config={config} save={apply} close={() => edit(null)} />}
    </>
  );
}
createRoot(document.getElementById('app')).render(<App />);
