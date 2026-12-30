import { useStartApp } from '../StartAppButton';
import type { UatStackSummary } from '../UatStackStatus';
import type { WorkspaceStackHealth } from '../ZoneCOverviewTabs/queries';
import styles from '../styles/command-deck.module.css';

/**
 * FeatureAppLink — 'app ↗' chip on an expanded issue tree row linking to the
 * workspace's frontend URL (e.g. https://feature-min-850.myn.localhost).
 * The link renders only while the Docker stack is live (healthy/starting):
 * gating on live stack state, not phase, is what keeps PAN-2996's bogus
 * planning-phase chip from recurring. While the app was stopped on purpose
 * (an idle stop or memory reclaim, `stackHealth.reclaimed`) or the whole
 * stack is stopped, the row offers a 'start app' button instead (PAN-5649):
 * it opens the app URL, whose wake page waits for the app, and asks the
 * dashboard to start the stack.
 */
/** Merge-ready UAT stack-state chip (extracted verbatim from FeatureItem). */
export function FeatureUatChip({ summary }: { summary: UatStackSummary | null }) {
  if (!summary) return null;
  return (
    <span
      className={`${styles.featureBadge} ${summary.active ? styles.featureBadge_paused : styles.featureBadge_running}`}
      data-testid="feature-uat-stack"
      title="UAT workspace Docker stack status"
    >
      {`UAT ${summary.state === 'stale' ? 'idle' : summary.state}`}
    </span>
  );
}

export function FeatureAppLink({ issueId, frontendUrl, summary, stackHealth }: {
  issueId: string;
  frontendUrl?: string;
  summary: UatStackSummary | null;
  stackHealth?: WorkspaceStackHealth;
}) {
  if (!frontendUrl) return null;
  const stoppedOnPurpose = (stackHealth?.reclaimed?.length ?? 0) > 0;
  if (stoppedOnPurpose || summary?.state === 'stopped') {
    return <StartAppChip issueId={issueId} frontendUrl={frontendUrl} />;
  }
  const live = summary?.state === 'healthy' || summary?.state === 'starting';
  if (!live) return null;
  return (
    <a
      href={frontendUrl}
      target="_blank"
      rel="noreferrer"
      className={styles.featureBadge}
      data-testid="feature-open-frontend"
      title={`Open ${frontendUrl}`}
      onClick={(e) => e.stopPropagation()}
    >
      app ↗
    </a>
  );
}

function StartAppChip({ issueId, frontendUrl }: { issueId: string; frontendUrl: string }) {
  const { pending, start } = useStartApp(issueId, frontendUrl);
  return (
    <button
      type="button"
      className={styles.featureBadge}
      data-testid="feature-start-app"
      title={`Start ${issueId}'s stopped app containers and open ${frontendUrl}`}
      disabled={pending}
      onClick={(event) => {
        event.stopPropagation();
        start();
      }}
    >
      {pending ? 'starting…' : 'start app'}
    </button>
  );
}
