/**
 * Small Deft badges for existing rows (PAN-4849 WI-14, WI-15). Labels are
 * neutral: only existing state badges carry color.
 */
import { CockpitPill } from '../Stage/cockpit/CockpitCard';
import { useDeftIssueSummary } from './queries';

/** `Deft: <handoffState>` in the phase rail's ship cell, for a Deft issue with a delivery state. */
export function DeftDeliveryChip({ issueId }: { issueId: string }) {
  const { summary } = useDeftIssueSummary(issueId);
  if (!summary?.handoffState) return null;
  return <CockpitPill tone="muted" className="mt-1.5">Deft: {summary.handoffState}</CockpitPill>;
}

/**
 * `spec drift <n>` (Deft's own ledger of uncovered scope work) and
 * `install drift <n>` (hidden install files changed after install, BD-12).
 */
export function DeftDriftBadges({ issueId }: { issueId: string }) {
  const { summary } = useDeftIssueSummary(issueId);
  const badges = [
    summary && summary.specDriftUnresolved > 0 ? `spec drift ${summary.specDriftUnresolved}` : null,
    summary && summary.installDrift > 0 ? `install drift ${summary.installDrift}` : null,
  ].filter((label): label is string => label !== null);
  if (badges.length === 0) return null;
  return (
    <span data-section="Deft drift badges" className="inline-flex flex-wrap gap-1.5">
      {badges.map((label) => <CockpitPill key={label} tone="muted" className="mt-1.5">{label}</CockpitPill>)}
    </span>
  );
}
