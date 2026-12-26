import { useId, useState } from 'react';
import { Link2, Search } from 'lucide-react';

/** Keeps what the user types until it is a number, so an empty box never becomes 0. */
export function NumberField({ label, value, on }) {
  const [text, type] = useState(null);
  return (
    <input
      type="number"
      step="any"
      aria-label={label}
      value={text ?? value}
      onChange={(e) => {
        type(e.target.value);
        if (e.target.value !== '' && Number.isFinite(+e.target.value)) on(+e.target.value);
      }}
      onBlur={() => type(null)}
    />
  );
}

/** The exact timestamp stays editable as text. The picker writes UTC. */
export function DateField({ label, value, on }) {
  const date = new Date(value);
  const local = Number.isNaN(date.getTime())
    ? ''
    : new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  return (
    <span className="date">
      <input
        aria-label={label}
        value={value}
        placeholder="2026-01-31T09:00:00Z"
        onChange={(e) => on(e.target.value)}
      />
      <input
        type="datetime-local"
        aria-label={'Pick ' + label.toLowerCase()}
        value={local}
        onChange={(e) => {
          if (e.target.value) on(new Date(e.target.value).toISOString().replace('.000Z', 'Z'));
        }}
      />
    </span>
  );
}

export function EdgeType({ label, value, on }) {
  const id = useId();
  return (
    <>
      <input aria-label={label} list={id} value={value} onChange={(e) => on(e.target.value)} />
      <datalist id={id}>
        {['blocks', 'informs', 'invalidates', 'suggests'].map((type) => (
          <option key={type} value={type} />
        ))}
      </datalist>
    </>
  );
}

export function FieldFinder({ value, on }) {
  return (
    <div className="search find">
      <Search />
      <input
        type="search"
        aria-label="Find a field"
        placeholder="Find a field"
        value={value}
        onChange={(e) => on(e.target.value)}
      />
    </div>
  );
}

/** The links a rename or removal leaves broken, and the one action that repairs them. */
export function LinkImpact({ links, on }) {
  if (!links.length) return null;
  return (
    <div className="impact" role="status">
      <strong>
        <Link2 />
        This change breaks {links.length} {links.length === 1 ? 'link' : 'links'}
      </strong>
      <ul>
        {links.map((link, i) => (
          <li key={i}>
            <code>{link.text}</code> {link.next ? 'will use ' + link.next : 'will be removed'}
          </li>
        ))}
      </ul>
      <button className="edit" onClick={on}>
        Update links
      </button>
    </div>
  );
}
