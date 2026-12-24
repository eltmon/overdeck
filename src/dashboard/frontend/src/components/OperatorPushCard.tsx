/**
 * OperatorPushCard — an operator-push wait in the Needs-you list (PAN-7128 WI-21).
 *
 * Shows what `pan done` printed (the `fix` text), then for a `push` wait each
 * repository's branch, its commits and a copy button for the push command. A
 * `pull-request` or `nothing-to-push` wait shows only its text: there is
 * nothing left to push.
 */
import { useState } from 'react';

import type { Decision } from '../lib/useDecisions';
import { describePendingInput } from '../lib/pendingInput';
import { operatorPushCommand } from '../lib/operatorPush';
import styles from './styles/decisions.module.css';

export function OperatorPushCard({ decision }: { decision: Decision }) {
  const wait = decision.operatorPush;
  const [copied, setCopied] = useState<string | null>(null);
  if (!wait) return null;

  function copy(command: string) {
    void navigator.clipboard.writeText(command).then(() => setCopied(command), () => setCopied(null));
  }

  return (
    <div
      className={`${styles.row} ${styles.rowBlocking}`}
      data-testid="operator-push-card"
      data-decision-id={decision.id}
      data-blocking="true"
    >
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={`${styles.badge} ${styles.badgeBlocking}`}>{describePendingInput(decision.kinds)}</span>
          <span className={styles.subject}>{decision.label}</span>
        </div>
        <p className={styles.prompt} data-testid="operator-push-fix">{wait.fix}</p>
        {wait.status === 'push' && wait.repos.map((repo) => {
          const command = operatorPushCommand(repo);
          return (
            <div key={repo.repoKey} className={styles.meta} data-testid="operator-push-repo">
              <div>{repo.branch} · {repo.commitCount} commit(s)</div>
              <ul>
                {repo.commits.map((commit) => <li key={commit.sha}>{commit.sha.slice(0, 8)} {commit.subject}</li>)}
              </ul>
              <code>{command}</code>{' '}
              <button type="button" className={styles.answer} onClick={() => copy(command)}>
                {copied === command ? 'Copied' : 'Copy push command'}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
