/** PAN-8189 WI-3: the parts the sections of the memory page share. */
import type { MouseEvent, ReactNode } from 'react';

import formStyles from '../shared/ModalForm.module.css';
import { touchable } from './chats-thread';
import type { ManagedBotAnswer } from './managedBotsApi';
import type { Opened } from './memory-drafts';

/** Where the keyboard goes on: a row, the first button in it, or the heading of the section when the row is not there. */
export interface Place {
  section: string;
  row?: string | undefined;
  button?: boolean;
}

export interface After<T> {
  /** What is done with this change. Whatever else is open stays open. */
  closes?: string[];
  /** Only for a person whose button or form is gone after the change. */
  focus: Place | ((value: T) => Place);
  /** The form says itself that the change was refused. */
  isForm?: boolean;
}

export interface EditorActions {
  busy: boolean;
  /** Runs one change, then loads the page again and says `done`. The page stays where it is. */
  run: <T>(change: () => Promise<ManagedBotAnswer<T>>, done: string, after: After<T>) => Promise<ManagedBotAnswer<T>>;
  /** One form or history is open at a time. Asks before a changed text is dropped. */
  open: (next: Opened) => void;
  isOpen: (id: string) => boolean;
  /** The same question, and then the focus goes back to what opened it. */
  close: () => void;
  /** The same question, and then the Bots page. */
  leave: () => void;
  /** The same question, and then the accounts that were connected for this bot (PAN-8197). */
  toApps: () => void;
  /** Asks only when the changed text belongs to one of these. */
  mayDrop: (ids: string[]) => Promise<boolean>;
}

const RING = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary';
/** A row can take the focus, so that nobody lands on a button that changes something. */
export const rowProps = (id: string) => ({ 'data-row': id, tabIndex: -1, className: `rounded-sm px-4 py-3 ${RING} focus-visible:-outline-offset-2` });

export function nextRow(id: string): string | undefined {
  const next = document.querySelector(`[data-row="${id}"]`)?.nextElementSibling;
  return next instanceof HTMLElement ? next.dataset['row'] : undefined;
}

export function Section({ title, hint, empty, count, after, children }: { title: string; hint?: ReactNode; empty: string | null; count: number; after?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="mt-6">
      <h2 tabIndex={-1} className={`w-fit rounded-sm text-base font-medium text-foreground ${RING}`}>{title}</h2>
      {hint && <p className="mt-1 text-sm text-muted-foreground">{hint}</p>}
      {count > 0
        ? <ul aria-label={title} className="mt-2 divide-y divide-border rounded-lg border border-border">{children}</ul>
        : <p className="mt-2 text-sm text-muted-foreground">{empty ?? 'Nothing here matches your search.'}</p>}
      {after}
    </section>
  );
}

export function EditOnBotsPage({ onLeave }: { onLeave: () => void }) {
  const go = (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    onLeave();
  };
  return <>Change these under <a href="/bots" className="text-primary underline underline-offset-2" onClick={go}>Edit on the Bots page</a>.</>;
}

export function Actions({ busy, actions }: { busy: boolean; actions: Array<{ label: string; name: string; run: () => void; primary?: boolean }> }) {
  // Not `disabled` while a change runs: that would drop the keyboard focus.
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {actions.map(({ label, name, run, primary }) => (
        <button key={label} type="button" className={`${primary ? formStyles.primaryButton : formStyles.button} ${touchable}`} aria-label={name} aria-disabled={busy} onClick={() => { if (!busy) run(); }}>{label}</button>
      ))}
    </div>
  );
}
