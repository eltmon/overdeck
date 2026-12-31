/**
 * The head of the three parts of Backlog (PAN-8038): the title and the parts stand at the same place on each, and what
 * belongs to the open part follows them.
 */
import { useEffect, useRef, type ReactNode } from 'react';

import { pressBacklogPart, showBacklogHead, takeBacklogFocus, type BacklogPart } from '../backlogMapAddress';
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
  const buttons = useRef<HTMLDivElement>(null);
  useEffect(() => showBacklogHead(part, project), [part, project]);
  // Order books is another page than the other two parts, so the pressed button is gone when the new part shows.
  useEffect(() => {
    if (takeBacklogFocus(part)) buttons.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
  }, [part]);

  return (
    <header className={styles.head}>
      <h1>Backlog</h1>
      <div ref={buttons} className={styles.segments} role="group" aria-label="View">
        {PARTS.map((entry) => (
          <button key={entry.part} type="button" aria-pressed={part === entry.part} onClick={() => pressBacklogPart(entry.part, project, part)}>{entry.label}</button>
        ))}
      </div>
      {children}
    </header>
  );
}
