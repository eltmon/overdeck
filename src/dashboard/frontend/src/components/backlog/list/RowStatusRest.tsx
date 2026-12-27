import type { RowStatus } from './rowStatus';
import styles from './issueTable.module.css';

/** The status after its headline. PAN-7562: the conversation that builds the issue is a link; its click does not open the issue. */
export function RowStatusRest({ status }: { status: RowStatus }) {
  if (!status.link) return <>{status.rest}</>;
  return (
    <>
      {': '}
      <a href={status.link.href} className={styles.linkButton} onClick={(event) => event.stopPropagation()}>{status.link.text}</a>
    </>
  );
}
