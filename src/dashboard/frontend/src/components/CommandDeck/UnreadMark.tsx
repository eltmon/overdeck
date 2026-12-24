/** PAN-7135: the small square that says a conversation has something new. The hidden text carries the meaning. */
import css from './styles/conversation-thread.module.css';

export function UnreadMark() {
  return <span className={css.unread} title="Unread" data-testid="unread-mark"><span className="sr-only">Unread. </span></span>;
}
