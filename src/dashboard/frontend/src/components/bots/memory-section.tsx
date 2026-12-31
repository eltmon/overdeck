/** PAN-8189 WI-3: the parts the sections of the memory page share. */
import type { ReactNode } from 'react';

import formStyles from '../shared/ModalForm.module.css';
import { touchable } from './chats-thread';
import type { ManagedBotAnswer } from './managedBotsApi';

export interface EditorActions {
  busy: boolean;
  /** Runs one change, then loads the page again, says `done`, and puts the focus on its heading. */
  run: (change: () => Promise<ManagedBotAnswer<unknown>>, done: string) => Promise<ManagedBotAnswer<unknown>>;
  /** One form or history is open at a time. */
  open: (id: string) => void;
  isOpen: (id: string) => boolean;
  /** The focus goes back to what opened it. */
  close: () => void;
}

export function Section({ title, hint, empty, count, after, children }: { title: string; hint?: string; empty: string | null; count: number; after?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="mt-6">
      <h2 className="text-base font-medium text-foreground">{title}</h2>
      {hint && <p className="mt-1 text-sm text-muted-foreground">{hint}</p>}
      {count > 0
        ? <ul aria-label={title} className="mt-2 divide-y divide-border rounded-lg border border-border">{children}</ul>
        : <p className="mt-2 text-sm text-muted-foreground">{empty ?? 'Nothing here matches your search.'}</p>}
      {after}
    </section>
  );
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
