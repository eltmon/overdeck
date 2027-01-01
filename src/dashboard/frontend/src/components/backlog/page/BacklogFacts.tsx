/**
 * PAN-6396: the Backlog page in one look. What is in progress, what starts
 * next, what waits, and what needs the operator's release. Each fact jumps to
 * its rows. Props only.
 */
import type { ReactNode } from 'react';
import { keptWords, type ProjectScanGap } from '../../CommandDeck/projectScan';
import type { BacklogRow } from '../list/backlogRows';
import { joinIssues } from './whyNotRunning';
import styles from './backlogPage.module.css';

export type FactTarget = 'lanes' | 'next' | 'waiting' | 'notReleased';

export interface BacklogFactsProps {
  /** Issue count per lane key, parent tickets left out; null while nothing says yet what is running. */
  lanes: { building: number; review: number; ready: number; stalled: number } | null;
  /** PAN-7251: the project's issues are not all known, so `lanes` may miss some. */
  scan?: ProjectScanGap;
  /** With `scan`: when the rows from before the server's start were read. */
  keptAt?: string;
  rows: readonly BacklogRow[];
  slots: { inUse: number; free: number } | null;
  onJump: (target: FactTarget) => void;
  /** Only keeps the room, so that the list below stays where it is when the facts are known (PAN-8285). */
  reserve?: boolean;
}

function Fact({ target, value, word, caption, dot, onJump }: {
  target: FactTarget; value: ReactNode; word: string; caption: string; dot?: 'live' | 'need'; onJump: (target: FactTarget) => void;
}) {
  return (
    <button type="button" className={styles.fact} data-fact={target} title={caption} onClick={() => onJump(target)}>
      <span className={styles.factLine}>
        {dot && <span aria-hidden className={styles.factDot} data-tone={dot} />}
        <b>{value}</b> {word}
      </span>
      <span className={styles.factSub}>{caption}</span>
    </button>
  );
}

export function BacklogFacts({ lanes, scan, keptAt, rows, slots, onJump, reserve = false }: BacklogFactsProps) {
  const { building, review, ready, stalled } = lanes ?? { building: 0, review: 0, ready: 0, stalled: 0 };
  const inProgress = building + review + ready + stalled;
  const laneWords = ([[building, 'building'], [review, 'in review'], [ready, 'to merge'], [stalled, 'stalled']] as const)
    .filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`).join(' · ');
  const laneCaption = !lanes
    ? scan === 'failed' || scan === 'asleep' ? 'What is running is not known' : 'Reading what is running'
    : `${laneWords || 'No issue is in flight'}${scan ? keptAt ? ` ${keptWords(scan, keptAt)}` : ' so far' : ''}`;
  const next = rows.filter((row) => row.group === 'next');
  const waiting = rows.filter((row) => row.group === 'waiting');
  const forArea = waiting.filter((row) => row.waitKind === 'area').length;
  const notReleased = rows.filter((row) => row.group === 'notReleased').length;
  const after = next.slice(1, 3).map((row) => row.issueId);
  const slotWords = slots && slots.free > 0 ? 'An agent slot is free' : 'When a slot opens';
  return (
    <div className={`${styles.facts}${reserve ? ' invisible' : ''}`} inert={reserve} data-testid={reserve ? 'backlog-facts-room' : 'backlog-facts'}>
      <Fact target="lanes" value={lanes ? inProgress : '…'} word="in progress" dot={inProgress > 0 && !keptAt ? 'live' : undefined} caption={laneCaption} onJump={onJump} />
      {next.length > 0
        ? <Fact target="next" value={next[0]!.issueId} word="starts next" caption={after.length > 0 ? `${slotWords}, then ${joinIssues(after)}` : slotWords} onJump={onJump} />
        : <Fact target={notReleased > 0 ? 'notReleased' : 'waiting'} value="Nothing" word="starts next" caption={waiting.length > 0 ? 'Every released issue waits for other work' : 'No issue is released and free to start'} onJump={onJump} />}
      <Fact target="waiting" value={waiting.length} word="waiting" caption={waiting.length === 0 ? 'No issue waits for other work' : `${waiting.length - forArea} for another issue · ${forArea} for a code area`} onJump={onJump} />
      <Fact
        target="notReleased"
        value={notReleased}
        word={notReleased === 1 ? 'needs your release' : 'need your release'}
        dot={notReleased > 0 ? 'need' : undefined}
        caption={notReleased === 0 ? 'No planned issue waits for you' : notReleased === 1 ? 'Planned, but nobody released it' : 'Planned, but nobody released them'}
        onJump={onJump}
      />
    </div>
  );
}
