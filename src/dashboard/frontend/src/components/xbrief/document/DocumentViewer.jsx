import { DagRenderer, layoutDag } from '../DagRenderer.tsx';
import { Editor } from './EditDialog.jsx';
import { useState, useEffect, useRef } from 'react';
import {
  FolderOpen,
  Download,
  ChevronRight,
  ChevronLeft,
  X,
  Plus,
  Search,
  GitBranch,
  BookOpen,
  Layers,
  SquarePen,
  ArrowUpRight,
  FileJson2,
  ClipboardCheck,
  Terminal,
  Network,
  CalendarDays,
  SlidersHorizontal,
  Link2,
  History,
  Users,
  PanelLeft,
  ArrowDown,
  Undo2,
  Milestone,
  FileCode2,
  ListChecks,
  ArrowLeft,
  Braces,
  CircleDot,
  Settings2,
  ArrowUp,
} from 'lucide-react';
import { canSave, infoKey, parse, rollup, validate } from '../../../../../../../packages/xbrief/model.mjs';
import { fields, words, countAC, kids, childKey, human, list, txt, put, at, diff } from './fields.js';
import { Fold, Mark, Data } from './Details.jsx';
import { statusReader } from './liveStatus.ts';
import { mapLineOf, mapStatusOf, mapTitleOf } from './planMap.ts';
import { PlanProgress } from './PlanProgress.tsx';
import { buildReadinessVerdict, summarizePlan } from './readiness.ts';
import { ReadinessPage } from './ReadinessPage.tsx';
// All file operations belong to the host. `draft` restores edits a host kept through `onDraft`.
// `copy` names the other file those edits belong to, when the user had opened one with Open file.
// `statuses` are live, by ID, and never part of the document. With `follow`, the host passes a new
// `initial` when the plan changed, and the same object while it did not.
export function DocumentViewer({
  initial,
  draft = initial,
  copy,
  filename: originalName,
  readOnly: locked = false,
  onSave: persist,
  onDraft,
  notice: firstNotice = '',
  onClose,
  modeLabel,
  statuses,
  criticalPath,
  rich,
  inspection,
  initialPage = 'item',
  follow = false,
  keepsDraft = false,
}) {
  const [doc, set] = useState(draft),
    [base, load] = useState(copy ? copy.base : initial),
    [page, view] = useState(initialPage === 'item' && !initial.plan.items.length ? 'plan' : initialPage),
    [path, select] = useState(['plan', 'items', '0']),
    [q, query] = useState(''),
    [filter, filterBy] = useState(''),
    [config, edit] = useState(null),
    [drawer, menu] = useState(false),
    [zoom, scale] = useState(1),
    [undo, setUndo] = useState([]);
  const [opened, setOpened] = useState(copy ? copy.name : null);
  const [notice, report] = useState(firstNotice);
  if (follow && !opened) {
    // A reader shows exactly what the host passes. An editor keeps unsaved edits.
    const stale = locked ? doc !== draft || base !== initial : doc === base && base !== initial;
    if (stale) {
      set(draft);
      load(initial);
      setUndo([]);
      if (!at(draft, path)) {
        select(['plan', 'items', '0']);
        if (page === 'item') view('plan');
      }
    }
  }
  const statusOf = statusReader(base, opened ? undefined : statuses);
  // The status shown for an item. A container marked `auto` takes its children's.
  const stateOf = (t) => {
    const own = statusOf(t);
    if (own !== 'auto') return own;
    const children = kids(t).map((c) => ({ status: stateOf(c) === 'in_progress' ? 'running' : stateOf(c) }));
    return rollup({ items: children }) || 'auto';
  };
  // The host formats text. Without it, a document stays plain text.
  const prose = (v) => (rich ? <div className="rich">{rich.text(txt(v) ?? '')}</div> : <p>{txt(v)}</p>);
  // The host saves the policy at once. It is not part of the draft, and not of another opened file.
  const policy = opened ? undefined : inspection;
  const filename = opened ?? originalName;
  const readOnly = locked || !canSave(doc);
  const onSave = opened ? undefined : persist;
  const input = useRef(null);
  const reported = useRef(false);
  const main = useRef(null),
    rail = useRef(null),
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
  useEffect(() => {
    // Report "no edits" only after reporting some, so opening a plan never clears a draft made elsewhere.
    if (!modified && !reported.current) return;
    reported.current = modified;
    // A copy is never the host file's draft: the host must not offer to save it there.
    onDraft?.(modified ? doc : null, opened === null ? undefined : { name: opened, base });
  }, [doc, base, opened, modified, onDraft]);
  const index = new Map();
  function add(item, path) {
    if (item.id) index.set(item.id, path);
    kids(item).forEach((v, i) => add(v, [...path, childKey(item), String(i)]));
  }
  items.forEach((v, i) => add(v, [...ip, 'items', String(i)]));
  useEffect(() => {
    if (page !== 'map') return;
    const nodes = Array.from(main.current.getRootNode().querySelectorAll('[data-node-id]'));
    const paths = Array.from(
      main.current.getRootNode().querySelectorAll('.diagram .stroke-muted-foreground path'),
    );
    const deps = edges.filter(
      (e) => e.type === 'blocks' && items.some((x) => x.id === e.from) && items.some((x) => x.id === e.to),
    );
    const current = items[idx]?.id;
    const highlight = (id) => {
      let nbr = new Set();
      paths.forEach((el, i) => {
        const edge = deps[i];
        if (!edge) return;
        const hit = edge.from === id || edge.to === id;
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
  }, [page, idx, zoom, doc, statuses]);
  useEffect(() => {
    // Apart from the effect above, so a refresh never moves the map.
    if (page !== 'map') return;
    const nodes = Array.from(main.current.getRootNode().querySelectorAll('[data-node-id]'));
    const current = items[idx]?.id;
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
  }, [page, idx, zoom]);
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
  // An item without an ID goes by its position, `@0`.
  const target = (id) => {
    if (id.startsWith('@')) jump(+id.slice(1));
    else if (index.has(id)) go('item', index.get(id));
  };
  useEffect(() => {
    if (!main.current || q || page !== 'item') return;
    const row = main.current.getRootNode().querySelector('.item.selected');
    const box = row?.closest('.list');
    // Not `scrollIntoView`, which would scroll the page around the viewer too.
    if (box) box.scrollTop = row.offsetTop - box.offsetTop - (box.clientHeight - row.offsetHeight) / 2;
  }, [idx, page, drawer, filter]);
  useEffect(() => {
    function keys(e) {
      if (config || e.composedPath()[0]?.closest?.('input,textarea,select')) return;
      if (e.key === '/') {
        e.preventDefault();
        menu(true);
        search.current.focus();
      }
      if (e.key === 'Escape' && (drawer || onClose)) {
        // Handled here, so the page behind the viewer must not close as well.
        e.stopPropagation();
        if (drawer) menu(false);
        else close();
      }
    }
    // In the dashboard, keys pressed outside the viewer belong to other panes.
    const target = main.current.getRootNode().host ?? window;
    target.addEventListener('keydown', keys);
    return () => target.removeEventListener('keydown', keys);
  });
  useEffect(() => {
    if (!modified) return;
    const leaving = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', leaving);
    return () => window.removeEventListener('beforeunload', leaving);
  }, [modified]);
  function close() {
    if (keepsDraft || !modified || confirm('Discard draft edits?')) onClose();
  }
  function apply(d, remember = true) {
    if (remember) setUndo((old) => [...old.slice(-29), doc]);

    set(d);
    if (!at(d, path)) go('plan', ['plan', 'items', '0']);
  }
  async function openCopy(file) {
    if (!file || (modified && !confirm('Replace the current draft?'))) return;
    try {
      const next = parse(await file.text());
      setOpened(file.name);
      set(next);
      load(next);
      setUndo([]);
      query('');
      filterBy('');
      report('');
      go('plan', ['plan', 'items', '0']);
    } catch (err) {
      report(err.message);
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
    if (readOnly) return null;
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
  function group(title, icon, pa, group, keys = words(fields[group])) {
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
          !readOnly && (
            <button
              className="edit"
              onClick={() => edit({ title: label, parts: [[pa, [...keys, 'x-extension']]] })}
            >
              <Plus />
              Edit extensions
            </button>
          )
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
  const types = [...new Set(items.map((i) => i.metadata?.kind).filter((x) => typeof x === 'string'))];
  const shown = items
    .map((item, position) => ({ item, position }))
    .filter(
      ({ item: i }) =>
        (!filter || i.metadata?.kind === filter) &&
        (!q || JSON.stringify(i).toLowerCase().includes(q.toLowerCase())),
    );
  const summaryTitle = p.title.split(' (')[0];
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
  const progress = statuses && !opened && (
    <PlanProgress className="progress" summary={summarizePlan(doc, stateOf)} />
  );
  const act = t?.narrative || {},
    ac = kids(t).filter((c) => c.metadata?.kind === 'acceptance_criterion');
  function criterion(a) {
    const child = [...path, childKey(t), String(kids(t).indexOf(a))];
    return (
      <div className="criterion" key={child.join('.')}>
        <button className="criterionMain" onClick={() => go('item', child)}>
          <Mark s={stateOf(a)} />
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
    const legacy = ['0.5', '0.7'].includes(uid.version);
    const key = parent !== p && legacy && !parent.items ? 'subItems' : childKey(parent),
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
        {progress}
        {Object.entries(p.narratives || {}).map(([k, v]) => (
          <section key={k}>
            <h2>
              {human(k)}
              {pen(k, [[['plan', 'narratives'], [k]]])}
            </h2>
            {prose(v)}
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
              <div key={i}>
                <strong>
                  {rich && r.uri
                    ? rich.link(txt(r.uri), txt(r.label || r.title || r.uri))
                    : txt(r.label || r.title || r.type)}
                </strong>{' '}
                {txt(r.uri || r)}
                {typeof r === 'object' && (
                  <details>
                    <summary>Reference details</summary>
                    <Data v={r} />
                  </details>
                )}
              </div>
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
            <pre key={i}>{txt(v)}</pre>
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
            <pre key={i}>{txt(v)}</pre>
          ))}
          <h3>Expected results</h3>
          {list(md.expected_outputs).map((v, i) => (
            <p key={i}>{txt(v)}</p>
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
              <code key={k}>{txt(k)}</code>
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
            <Mark s={stateOf(t)} />
            {statusOf(t) === 'auto' && 'Auto · '}
            {human(stateOf(t) === 'auto' ? 'mixed' : stateOf(t))}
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
        {t.summary && prose(t.summary)}
        {Object.entries(act).map(([k, v]) => (
          <section className="action" key={k}>
            <h2>
              {human(k)}
              {pen(k, [[[...path, 'narrative'], [k]]])}
              <b />
              {k === Object.keys(act)[0] && !readOnly && (
                <button
                  title="Manage narratives"
                  aria-label="Manage narratives"
                  onClick={() => edit({ title: 'Item narratives', parts: [[[...path, 'narrative']]] })}
                >
                  <Plus />
                </button>
              )}
            </h2>
            {prose(v)}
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
            {!readOnly && (
              <button aria-label="Add criterion" onClick={() => newItem(t, true)}>
                <Plus />
              </button>
            )}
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
                    <Mark s={stateOf(a)} />
                    {a.title}
                    <b />
                    <ChevronRight />
                  </button>
                ),
            )}
          </section>
        )}
        <div className="childtools">
          {!readOnly && (
            <button onClick={() => newItem(t)}>
              <Plus />
              Add child item
            </button>
          )}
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
            ['Kind', md.kind],
            ['Type', t.type],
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
            {!readOnly && (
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
            )}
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
      title: mapTitleOf(v.title, stateOf(v)),
      assignee: mapLineOf(v),
      status: mapStatusOf(stateOf(v)),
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
        <div className="brand" aria-label="xBRIEF">
          <Layers />
          <span>xBRIEF</span>
        </div>
        <button className="doc" onClick={() => go('plan')} title={p.title}>
          {ticket && <span>{ticket}</span>}
          {summaryTitle}
        </button>
        <b />
        <span className="snapshot">
          {opened ? (readOnly ? 'Read only · ' : 'Copy only · ') + filename : modeLabel}
        </span>
        {modified && undo.length > 0 && (
          <button
            aria-label="Undo"
            onClick={() => {
              apply(undo.at(-1), false);
              setUndo(undo.slice(0, -1));
            }}
          >
            <Undo2 />
          </button>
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
            {onSave ? 'Review & save' : 'Review edits'}
          </button>
        )}
        <input
          hidden
          type="file"
          accept=".json"
          ref={input}
          onChange={(event) => {
            openCopy(event.target.files[0]);
            event.target.value = '';
          }}
        />
        {/* Another file opened over a followed plan would hide the plan with no way back. */}
        {!(follow && locked) && (
          <button className="file" aria-label="Open file" onClick={() => input.current.click()}>
            <FolderOpen />
            <span>Open file</span>
          </button>
        )}
        <button className="export" aria-label="Export copy" onClick={download}>
          <Download />
          <span>Export copy</span>
        </button>
        {onClose && (
          <button aria-label="Close document" onClick={close}>
            <X />
          </button>
        )}
      </header>
      {notice && (
        <div role="alert">
          {notice}
          <button onClick={() => report('')}>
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
            {nav('readiness', 'Readiness', ListChecks)}
          </div>
          <div className="listhead">
            <h2>
              Work items <span className="count">{items.length}</span>
              <b />
              {!readOnly && (
                <button aria-label="Add work item" onClick={() => newItem(p)}>
                  <Plus />
                </button>
              )}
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
            {shown.map(({ item: i, position }) => {
              const checks = kids(i).filter((c) => c.metadata?.kind === 'acceptance_criterion');
              const state = stateOf(i);
              return (
                <button
                  key={position}
                  onClick={() => jump(position)}
                  className={'item ' + (selected && idx === position ? 'selected' : '')}
                  title={[i.title, human(state), i.priority, i.metadata?.difficulty].filter(Boolean).join(' · ')}
                >
                  <span className="num">{String(position + 1).padStart(2, '0')}</span>
                  <span>
                    <strong>
                      <span>{i.id || txt(i.type) || 'Work item'}</span>
                      {checks.length > 0 && (
                        <small title="Criteria completed">
                          {checks.filter((c) => stateOf(c) === 'completed').length}/{checks.length}
                        </small>
                      )}
                      <Mark s={state} />
                    </strong>
                    <span>{i.title}</span>
                  </span>
                </button>
              );
            })}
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
                  : page === 'readiness'
                    ? 'Readiness'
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
                {progress}
                <div className="graph">
                  <div
                    className="diagram"
                    style={{ width: Math.max(450, layoutDag(dag, blocks).width * zoom) }}
                  >
                    <DagRenderer
                      nodes={dag}
                      edges={blocks}
                      showLegend={false}
                      showStatus={false}
                      onNodeClick={target}
                    />
                  </div>
                </div>
                <div className="legend">
                  <span>
                    <i data-status="done" />
                    done
                  </span>
                  <span>
                    <i data-status="in-progress" />
                    happening now
                  </span>
                  <span>
                    <i data-status="waiting" />
                    waiting its turn
                  </span>
                  <span>
                    <i data-status="blocked" />
                    needs attention
                  </span>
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
                      {Object.keys(e).length > 3 && (
                        <details>
                          <summary>Details</summary>
                          <Data v={e} />
                        </details>
                      )}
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
                              {txt(v?.summary ?? v)}
                              {pen('decision ' + (i + 1), [[['plan', 'autoDecisions', String(i)]]])}
                            </h2>
                            {prose(v?.rationale)}
                            {v &&
                              typeof v === 'object' &&
                              Object.keys(v).some((k) => !['summary', 'rationale'].includes(k)) && (
                                <details>
                                  <summary>Decision details</summary>
                                  <Data v={v} />
                                </details>
                              )}
                          </section>
                        ))}
                        {pen('decisions', [[ip, fields.decisions]], 'Manage decisions')}
                      </>
                    ) : page === 'readiness' ? (
                      <ReadinessPage
                        verdict={buildReadinessVerdict(doc, stateOf)}
                        criticalPath={opened ? undefined : criticalPath}
                        onOpen={target}
                      />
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
                      <Data
                        v={uid}
                        only={policy ? Object.keys(uid).filter((k) => k !== 'inspectionPolicy') : undefined}
                      />
                      {policy && (
                        <>
                          <label className="input">
                            <span>Inspection policy</span>
                            <select
                              value={policy.value}
                              disabled={policy.disabled}
                              onChange={(e) => policy.onChange(e.target.value)}
                            >
                              {words('auto never fast deep').map((k) => (
                                <option key={k}>{k}</option>
                              ))}
                            </select>
                          </label>
                          {policy.note && <p className="meta">{policy.note}</p>}
                        </>
                      )}
                      {validate(doc).map((message) => (
                        <p key={message} className="meta">
                          {message}
                        </p>
                      ))}
                      {custom('Document extensions', [], hp[0] + ' plan')}
                      {!readOnly && (
                        <button
                          className="edit"
                          onClick={() => edit({ title: 'Organize work items', parts: [[['plan', 'items']]] })}
                        >
                          <ListChecks />
                          Organize work items
                        </button>
                      )}
                    </>
                  )}
                </aside>
              </>
            )}
          </div>
        </div>
      </div>
      {config && (
        <Editor
          doc={doc}
          config={config}
          save={apply}
          readOnly={readOnly}
          onSave={
            onSave
              ? async (next) => {
                  await onSave(next);
                  load(next);
                  setUndo([]);
                }
              : undefined
          }
          close={() => edit(null)}
        />
      )}
    </>
  );
}
