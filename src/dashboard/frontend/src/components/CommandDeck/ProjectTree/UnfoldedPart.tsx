/**
 * UnfoldedPart — the agents and conversations under an unfolded issue row
 * (PAN-8276). The rows below it must not move under the pointer while they are
 * read, so it keeps the room it needed when this browser last showed it:
 * invisible rows of the same classes stand in the same grid cell, as high as the
 * rows were then, where the list is about as wide. It shows what is known at once. What needs more room than there is comes as one line, such
 * as "4 agents", and a press on it shows them all.
 *
 * It is mounted only while the row is unfolded, so each unfolding starts anew.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import styles from '../styles/command-deck.module.css';

interface UnfoldedPartProps {
  issueId: string;
  /** True while the agents or the conversations are read. */
  reading: boolean;
  /** How many agent rows and conversation rows `children` draws, as far as they are known. */
  agents: number;
  conversations: number;
  children: ReactNode;
}

/** `height` and `width` are those of the rows: a narrow list wraps their words. */
interface Room { agents: number; conversations: number; height?: number; width?: number }

const roomKey = (issueId: string) => `mc-feature-room:${issueId}`;

function readRoom(issueId: string): Room {
  try {
    const kept = /^(\d+),(\d+)(?:,([\d.]+),([\d.]+))?$/.exec(localStorage.getItem(roomKey(issueId)) ?? '');
    if (kept) return { agents: Number(kept[1]), conversations: Number(kept[2]), height: Number(kept[3] ?? 0), width: Number(kept[4] ?? 0) };
  } catch { /* no storage */ }
  return { agents: 0, conversations: 0 };
}

function writeRoom(issueId: string, { agents, conversations, height, width }: Room): void {
  const size = height && width ? `,${Math.round(height * 100) / 100},${Math.round(width * 100) / 100}` : '';
  try {
    if (agents + conversations > 0) localStorage.setItem(roomKey(issueId), `${agents},${conversations}${size}`);
    else localStorage.removeItem(roomKey(issueId));
  } catch { /* no storage */ }
}

/** One line also in the narrowest list: a second one would move the rows below. */
const LINE = 'py-[4px] pr-[8px] text-[11px] text-muted-foreground';
const PLAIN = `${LINE} truncate pl-[28px]`;
const READING = 'Reading agents and conversations';
const NONE = 'No agents or conversations yet.';
/** Both stand in the one cell of the grid, so the part is as high as the higher of them. */
const CELL = 'col-start-1 row-start-1 min-w-0';
const NBSP = '\u00a0';

const count = (n: number, word: string) => (n > 0 ? `${n} ${word}${n === 1 ? '' : 's'}` : null);

export function UnfoldedPart({ issueId, reading, agents, conversations, children }: UnfoldedPartProps) {
  const [remembered] = useState(() => readRoom(issueId));
  const [room, setRoom] = useState(() => reading && remembered.agents + remembered.conversations > 0);
  const [pressed, setPressed] = useState(false);
  // Set once, when the reading ends: an agent that starts later does not make the rows late.
  const [verdict, setVerdict] = useState<'full' | 'late' | null>(reading ? null : 'full');
  const fits = agents <= remembered.agents && conversations <= remembered.conversations;
  if (verdict === null && !reading) setVerdict(fits ? 'full' : 'late');

  const known = agents + conversations > 0;
  const late = known && !pressed && (verdict === 'late' || (verdict === null && !fits));

  const keep = (box: DOMRect | undefined) => {
    writeRoom(issueId, { agents, conversations, height: box?.height, width: box?.width });
  };

  const drawn = useRef<HTMLDivElement>(null);
  // After every draw: a row changes its words, and with them its height. The one line says nothing about the rows.
  useLayoutEffect(() => {
    if (!reading && !late) keep(drawn.current?.getBoundingClientRect());
  });

  // Behind the one line the rows are drawn once, unseen, to learn how high they are here.
  const counts = `${agents},${conversations}`;
  const [measured, setMeasured] = useState('');
  const measuring = late && !reading && measured !== counts;
  const measure = (node: HTMLDivElement | null) => {
    if (!node) return;
    keep(node.getBoundingClientRect());
    setMeasured(counts);
  };

  const kept = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const { height, width } = remembered;
    const ghost = kept.current;
    if (!ghost || !height || !width) return;
    if (Math.abs(ghost.getBoundingClientRect().width - width) <= 20) ghost.style.minHeight = `${height}px`;
  }, [remembered]);

  const rows = useRef<HTMLDivElement>(null);
  const focusRows = useRef(false);
  useEffect(() => {
    if (!focusRows.current) return;
    focusRows.current = false;
    rows.current?.querySelector<HTMLElement>('button, a[href]')?.focus();
  }, [pressed]);

  let content: ReactNode;
  if (!known) {
    content = reading
      ? <p data-testid="feature-reading" title={READING} className={PLAIN}>{READING}</p>
      : <p data-testid="feature-empty" title={NONE} className={PLAIN}>{NONE}</p>;
  } else if (late) {
    const words = [count(agents, 'agent'), count(conversations, 'conversation')].filter(Boolean).join(' and ');
    content = (
      <button
        type="button"
        aria-expanded={false}
        data-testid="feature-late"
        title={words}
        className={`${LINE} flex w-full items-center gap-[4px] pl-[12px] text-left hover:text-foreground`}
        onClick={(event) => {
          focusRows.current = event.detail === 0; // A press with the keyboard: the line goes away under the focus.
          setPressed(true);
          setRoom(false);
        }}
      >
        <ChevronRight size={12} aria-hidden className="shrink-0" />
        <span className="min-w-0 truncate">{words}</span>
      </button>
    );
  } else {
    // `flow-root`, so that its box holds the margins of the list.
    content = (
      <div ref={drawn} className="flow-root">
        <div ref={rows} className={styles.sessionList}>{children}</div>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start">
      <div className={CELL}>
        {content}
        {measuring && (
          <div aria-hidden className="invisible h-0 overflow-hidden">
            <div ref={measure} className="flow-root">
              <div className={styles.sessionList}>{children}</div>
            </div>
          </div>
        )}
      </div>
      {room && (
        <div ref={kept} aria-hidden data-testid="feature-room" className={`${CELL} invisible pointer-events-none`}>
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
