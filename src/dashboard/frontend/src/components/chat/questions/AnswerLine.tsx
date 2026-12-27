/** "Answer to: <question>" at the top of the timeline after a jump, while that answer is on screen (PAN-7670). */
import { useEffect } from 'react';
import { X } from 'lucide-react';
import { compareTimelineKeys, type TimelineKey } from '@overdeck/contracts';
import type { VisibleRangeStore } from '../messageBars/visibleRange';
import styles from './questions.module.css';

/** The virtual rows are measured while the timeline lands: until then, what is on screen says nothing. */
export const LANDING_MS = 500;

export function AnswerLine({ question, answerKey, visibleRange, onClose }: {
  question: string;
  answerKey: TimelineKey;
  visibleRange: VisibleRangeStore;
  onClose: () => void;
}) {
  useEffect(() => {
    const check = () => {
      const range = visibleRange.get();
      if (range && (compareTimelineKeys(range.last, answerKey) < 0 || compareTimelineKeys(answerKey, range.first) < 0)) onClose();
    };
    let unsubscribe: (() => void) | undefined;
    const timer = setTimeout(() => {
      check();
      unsubscribe = visibleRange.subscribe(check);
    }, LANDING_MS);
    return () => {
      clearTimeout(timer);
      unsubscribe?.();
    };
  }, [answerKey, visibleRange, onClose]);

  return (
    <div className={styles.answerLine} role="status">
      <span className={styles.answerTo} title={question}><span className={styles.muted}>Answer to:</span> {question}</span>
      <button type="button" className={styles.close} aria-label="Hide this line" onClick={onClose}><X size={14} /></button>
    </div>
  );
}
