/**
 * GitHubAppCard — the user's GitHub App lacks a permission or an event (PAN-6896). Non-blocking:
 * no agent waits on it. Only the App's owner can change it, on GitHub's own pages, so the card
 * names each missing row and links to the exact page. The item goes away when a check finds the
 * rows.
 */
import type { Decision } from '../lib/useDecisions';
import { CheckGitHubAppButton, GitHubAppMissingRows } from './Settings/sections/GitHubAppMissing';
import styles from './styles/decisions.module.css';

export function GitHubAppCard({ decision }: { decision: Decision }) {
  const check = decision.githubApp?.check;
  if (!check) return null;
  return (
    <div className={styles.row} data-testid="github-app-card" data-decision-id={decision.id}>
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={styles.badge}>{decision.label}</span>
        </div>
        <p className={styles.prompt}>Some Overdeck features do not work fully until GitHub grants these:</p>
        <GitHubAppMissingRows check={check} />
        <div className="mt-2"><CheckGitHubAppButton /></div>
      </div>
    </div>
  );
}
