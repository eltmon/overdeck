/**
 * The head of the three parts of Backlog (PAN-8038): the title and the parts stand at the same place on each, and what
 * belongs to the open part follows them.
 */
import type { ReactNode } from 'react';

import { openBacklogPart, type BacklogPart } from '../backlogMapAddress';
import styles from './backlogPage.module.css';

const PARTS: ReadonlyArray<{ part: BacklogPart; label: string }> = [
  { part: 'list', label: 'What starts next' },
  { part: 'forecast', label: 'Forecast' },
  { part: 'orders', label: 'Order books' },
];

export function BacklogHead({ part, project, children }: {
  /** The part that is open. */
  part: BacklogPart;
  /** The project that another part opens with. */
  project: string | null;
  children: ReactNode;
}) {
  return (
    <header className={styles.head}>
      <h1>Backlog</h1>
      <div className={styles.segments} role="group" aria-label="View">
        {PARTS.map((entry) => (
          <button key={entry.part} type="button" aria-pressed={part === entry.part} onClick={() => openBacklogPart(entry.part, project, part)}>{entry.label}</button>
        ))}
      </div>
      {children}
    </header>
  );
}
