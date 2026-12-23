import { useState, useEffect, useRef } from 'react';
import { DateField, EdgeType, FieldFinder, LinkImpact, NumberField } from './EditFields.jsx';
import { Check, X, Plus, Undo2, ArrowUp, Copy } from 'lucide-react';
import { brokenLinks, schemaFor, resolve, validate, parse } from '../../../../../../../packages/xbrief/model.mjs';
import {
  words,
  kids,
  human,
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
  crumbs,
  duplicate,
  mentions,
} from './fields.js';
function Control({ data, schema, on, root, label, path = [], options, ids, top = false, find = '' }) {
  const typ = typeOf(schema, data),
    isList = Array.isArray(data);
  const [adding, add] = useState(false),
    [key, setKey] = useState(''),
    [type, as] = useState('string');
  const opts =
    options ||
    Object.keys({
      ...schema.properties,
      ...(path.at(-1) === 'narrative' ? root.$defs.Plan.properties.narratives.properties : {}),
      ...(['xBRIEFInfo', 'vBRIEFInfo'].includes(path.at(-1)) ? { inspectionPolicy: 1 } : {}),
    });
  const keys = options ? opts.filter((k) => Object.hasOwn(data, k)) : Object.keys(data || {});
  const missing = opts.filter(
    (k) => k !== 'x-extension' && !Object.hasOwn(data || {}, k) && mentions(k, undefined, find),
  );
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
          <NumberField label={human(label)} value={data} on={on} />
        ) : schema.format === 'date-time' ? (
          <DateField label={human(label)} value={data} on={on} />
        ) : label === 'type' && path.includes('edges') ? (
          <EdgeType label={human(label)} value={data} on={on} />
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
        if (!mentions(name, v, find)) return null;
        return (
          <div key={k} className="formrow">
            <Control
              root={root}
              label={String(name)}
              path={[...path, k]}
              data={v}
              schema={spec(k)}
              on={(v) => set(k, v)}
              ids={ids}
              find={mentions(name, undefined, find) ? '' : find}
            />
            <div className="ops">
              {isList && (
                <button
                  title="Duplicate entry"
                  onClick={() => {
                    const a = data.slice();
                    a.splice(i + 1, 0, duplicate(v, ids));
                    on(a);
                  }}
                >
                  <Copy />
                </button>
              )}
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
    <details className="nested" open={!keys.length || !!find || undefined}>
      <summary>
        {human(label)} <small>{keys.length}</small>
      </summary>
      {objectBody}
    </details>
  );
}
export function Editor({ doc, config: c, save, close, readOnly, onSave }) {
  const root = schemaFor(doc);
  const [draft, write] = useState(c.seed ?? doc),
    [raw, code] = useState(txt(doc)),
    [error, warn] = useState(''),
    [review, show] = useState(!!c.diff),
    [find, search] = useState(''),
    [linked, relinked] = useState(doc);
  const [saving, busy] = useState(false);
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
  draft.plan.items.forEach(walk);
  // Renaming or removing an item breaks its links. Show them before anything is applied.
  const broken = c.raw || c.diff ? { links: [] } : brokenLinks(linked, draft);
  function submit() {
    try {
      if (readOnly) return;
      const obj = c.raw ? parse(raw, doc) : draft;
      validate(obj, doc);
      save(obj);
      close();
    } catch (e) {
      warn(e.message);
    }
  }
  const changes = diff(c.diff || doc, draft);
  return (
    <dialog
      aria-label={c.title || 'Review edits'}
      ref={dialog}
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) close();
      }}
    >
      <div className="dialogtop">
        <h2>{review ? 'Review changes' : c.title}</h2>
        <b />
        <button aria-label="Close" disabled={saving} onClick={close}>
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
            readOnly={readOnly}
            value={raw}
            onChange={(e) => code(e.target.value)}
          />
        ) : (
          <>
            <FieldFinder value={find} on={search} />
            {c.parts.map(([path, keys, label], index) => {
            const schema = schemaAt(root, path);
            const opts = typeof keys === 'string' ? words(keys) : keys;
            return (
              <section key={index}>
                <div className="path">{crumbs(draft, path).join(' › ')}</div>
                {label && <h3>{label}</h3>}
                <Control
                  top
                  data={at(draft, path) ?? (schema.type === 'array' ? [] : {})}
                  path={path}
                  root={root}
                  schema={schema}
                  options={opts}
                  ids={ids}
                  find={find}
                  on={(v) => write(put(draft, path, v))}
                />
              </section>
            );
            })}
          </>
        )}
      </div>
      <LinkImpact
        links={broken.links}
        on={() => {
          const next = broken.fix();
          write(next);
          relinked(next);
        }}
      />
      {error && <div role="alert">{error}</div>}
      <footer>
        {readOnly ? (
          <button onClick={close}>Done</button>
        ) : c.diff ? (
          <>
            <button disabled={saving} onClick={c.reset}>
              <Undo2 />
              Reset draft
            </button>
            <b />
            {onSave ? (
              <button
                className="primary"
                disabled={saving}
                onClick={async () => {
                  busy(true);
                  try {
                    await onSave(doc);
                    close();
                  } catch (e) {
                    warn(e.message);
                    busy(false);
                  }
                }}
              >
                {saving ? 'Saving…' : 'Save to file'}
              </button>
            ) : (
              <button className="primary" onClick={close}>
                Done
              </button>
            )}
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
