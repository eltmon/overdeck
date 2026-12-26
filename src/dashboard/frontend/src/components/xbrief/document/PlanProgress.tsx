import type { PlanProgressSummary } from './readiness';

/**
 * How far a plan is (PAN-7198), in the document viewer and on the workspace page.
 * It sets no colors: the host styles it through `className`.
 */
export function PlanProgress({ summary, className }: { summary: PlanProgressSummary; className?: string }) {
  return (
    <div className={className} role="group" aria-label="Plan progress">
      <span>
        <strong>
          {summary.completed} of {summary.total}
        </strong>{' '}
        items complete
      </span>
      <div
        role="progressbar"
        aria-label={`${summary.percent} percent complete`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={summary.percent}
      >
        <div style={{ width: `${summary.percent}%` }} />
      </div>
      <span>
        <strong>{summary.happeningNow}</strong> happening now
      </span>
      <span>
        <strong>{summary.ready}</strong> ready
      </span>
      <span>
        <strong>{summary.waiting}</strong> waiting on edges
      </span>
      <span>
        <strong>{summary.lanes}</strong> execution lanes
      </span>
    </div>
  );
}
