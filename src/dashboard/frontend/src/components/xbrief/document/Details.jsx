import { CheckCircle2, ChevronDown, CircleAlert, CircleDashed, CircleDot, CircleSlash } from 'lucide-react';
import { human, nested } from './fields.js';
const iconFor = {
  completed: CheckCircle2,
  running: CircleDot,
  in_progress: CircleDot,
  blocked: CircleAlert,
  failed: CircleAlert,
  cancelled: CircleSlash,
};
export function Mark({ s }) {
  const I = iconFor[s] || CircleDashed;
  return <I className={'mark ' + s} />;
}
export function Fold({ icon: Icon, title, n, children, initial = false, action }) {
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
export function Data({ v, only }) {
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
