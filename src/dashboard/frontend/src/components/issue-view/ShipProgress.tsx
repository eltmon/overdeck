/**
 * ShipProgress (PAN-2499 WI-3, re-pointed by PAN-3917) — the merge gate.
 *
 * The merge door writes no record, so this shows what the forge says: whether
 * the PR is open, whether its checks are green, whether it is mergeable, and
 * whether it merged.
 */
import type { IssueShipModel } from './types';
import cockpitStyles from '../Stage/cockpit/shipTab.module.css';

function summary(ship: IssueShipModel): string {
  if (ship.status === 'closed') return 'Closed — no pull request is linked';
  if (ship.status === 'merged') return 'Merged to main';
  if (ship.status === 'ready') return 'Approved, green, and mergeable';
  if (!ship.prUrl) return 'No pull request yet';
  return ship.blockerReason ?? 'Waiting on the forge';
}

export function ShipProgress({ ship }: { ship: IssueShipModel }) {
  const merged = ship.status === 'merged';
  const blocked = ship.checks === 'red' || ship.mergeable === false;

  return (
    <div className={cockpitStyles.wrap} data-section="ship-progress-full">
      <div className={cockpitStyles.header}>
        <span className={cockpitStyles.title}>Ship — merge gate</span>
        <span
          data-ship-status={ship.status}
          className={`${cockpitStyles.badge} ${merged ? cockpitStyles.ok : blocked ? cockpitStyles.bad : cockpitStyles.idle}`}
        >
          {ship.status}
        </span>
      </div>

      <dl className={cockpitStyles.steps} data-section="ship-progress-facts">
        <div className={cockpitStyles.step} data-step-key="pr">
          <dt className={`${cockpitStyles.stepLabel} m-0`}>Pull request</dt>
          <dd className={`${cockpitStyles.stepLabel} m-0`}>
            {ship.prUrl
              ? <a href={ship.prUrl} target="_blank" rel="noreferrer">#{ship.prNumber ?? '—'}</a>
              : 'none'}
          </dd>
        </div>
        <div className={cockpitStyles.step} data-step-key="checks" data-step-state={ship.checks ?? 'pending'}>
          <dt className={`${cockpitStyles.stepLabel} m-0`}>Checks</dt>
          <dd className={`${cockpitStyles.stepLabel} m-0`}>{ship.checks === 'unknown' ? 'not known' : ship.checks ?? '—'}</dd>
        </div>
        <div className={cockpitStyles.step} data-step-key="mergeable">
          <dt className={`${cockpitStyles.stepLabel} m-0`}>Mergeable</dt>
          <dd className={`${cockpitStyles.stepLabel} m-0`}>
            {ship.mergeable === undefined ? '—' : ship.mergeable === null ? 'not known' : ship.mergeable ? 'yes' : 'no'}
          </dd>
        </div>
      </dl>

      <p className={cockpitStyles.empty} data-section="ship-progress-summary">{summary(ship)}</p>
    </div>
  );
}
