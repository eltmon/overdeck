/**
 * PAN-7135: the small square that says a conversation has something new.
 * `inside`: the news is in something folded below this row or header. The
 * hidden text carries the meaning.
 */
import css from './styles/conversation-thread.module.css';

export function UnreadMark({ inside = false }: { inside?: boolean }) {
  const text = inside ? 'Unread conversation inside' : 'Unread';
  return (
    <span className={css.unread} title={text} data-testid={inside ? 'unread-inside-mark' : 'unread-mark'}>
      <span className="sr-only">{text}. </span>
    </span>
  );
}
