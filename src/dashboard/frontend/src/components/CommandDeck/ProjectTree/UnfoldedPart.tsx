/**
 * UnfoldedPart — the agents and conversations under an unfolded issue row
 * (PAN-8276). The rows below it must not move under the pointer while they are
 * read, so it keeps the room it needed when this browser last showed it:
 * invisible rows of the same classes stand in the same grid cell. What needs
 * more room than there is comes as one line, such as "4 agents", and a press on
 * it shows them all.
 *
 * It is mounted only while the row is unfolded, so each unfolding starts anew.
 */
import { useEffect, useState, type ReactNode } from 'react';
import styles from '../styles/command-deck.module.css';

interface UnfoldedPartProps {
  issueId: string;
  /** True while the agents or the conversations are read. */
  reading: boolean;
  /** How many agent rows and conversation rows `children` draws. */
  agents: number;
  conversations: number;
  children: ReactNode;
}

interface Room { agents: number; conversations: number }

const roomKey = (issueId: string) => `mc-feature-room:${issueId}`;

function readRoom(issueId: string): Room {
  try {
    const kept = /^(\d+),(\d+)$/.exec(localStorage.getItem(roomKey(issueId)) ?? '');
    if (kept) return { agents: Number(kept[1]), conversations: Number(kept[2]) };
  } catch { /* no storage */ }
  return { agents: 0, conversations: 0 };
}

function writeRoom(issueId: string, { agents, conversations }: Room): void {
  try {
    if (agents + conversations > 0) localStorage.setItem(roomKey(issueId), `${agents},${conversations}`);
    else localStorage.removeItem(roomKey(issueId));
  } catch { /* no storage */ }
}

const LINE = 'py-[4px] pl-[28px] pr-[8px] text-[11px] text-muted-foreground';
/** Both stand in the one cell of the grid, so the part is as high as the higher of them. */
const CELL = 'col-start-1 row-start-1 min-w-0';
const NBSP = '\u00a0';

const count = (n: number, word: string) => (n > 0 ? `${n} ${word}${n === 1 ? '' : 's'}` : null);

export function UnfoldedPart({ issueId, reading, agents, conversations, children }: UnfoldedPartProps) {
  const [remembered] = useState(() => readRoom(issueId));
  const [room, setRoom] = useState(() => reading && remembered.agents + remembered.conversations > 0);
  const [shown, setShown] = useState<'reading' | 'full' | 'late'>(reading ? 'reading' : 'full');

  // Once, when the reading ends. An agent that starts later does not make the rows late.
  if (shown === 'reading' && !reading) {
    setShown(agents > remembered.agents || conversations > remembered.conversations ? 'late' : 'full');
  }

  useEffect(() => {
    if (!reading) writeRoom(issueId, { agents, conversations });
  }, [issueId, reading, agents, conversations]);

  let content: ReactNode;
  if (shown === 'reading' || (reading && agents + conversations === 0)) {
    content = <p data-testid="feature-reading" className={LINE}>Reading agents and conversations</p>;
  } else if (agents + conversations === 0) {
    content = <p data-testid="feature-empty" className={LINE}>No agents or conversations yet.</p>;
  } else if (shown === 'late') {
    content = (
      <button
        type="button"
        aria-expanded={false}
        data-testid="feature-late"
        className={`${LINE} block w-full text-left hover:text-foreground`}
        onClick={() => { setShown('full'); setRoom(false); }}
      >
        {[count(agents, 'agent'), count(conversations, 'conversation')].filter(Boolean).join(' and ')}
      </button>
    );
  } else {
    content = <div className={styles.sessionList}>{children}</div>;
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start">
      <div className={CELL}>{content}</div>
      {room && (
        <div aria-hidden data-testid="feature-room" className={`${CELL} invisible pointer-events-none`}>
          <div className={styles.sessionList}>
            {Array.from({ length: remembered.agents }, (_, index) => (
              <div key={`agent-${index}`} className={`${styles.sessionNode} ${styles.sessionNodeTwoLine}`}>
                <span className={styles.sessionIconSlot} />
                <span className={styles.sessionLabel}>{NBSP}</span>
                <span className={styles.sessionSecondLine}>{NBSP}</span>
              </div>
            ))}
            {Array.from({ length: remembered.conversations }, (_, index) => (
              <div key={`conversation-${index}`} className={styles.sessionNode}>
                <span className={styles.sessionIconSlot} />
                <span className={styles.sessionLabel}>{NBSP}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
