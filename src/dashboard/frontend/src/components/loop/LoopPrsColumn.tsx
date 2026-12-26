/**
 * PAN-6143 (WI-7, FR-15, FR-16, D-7, D-11) — the Loop page's PRs column: one
 * row per issue with a pull request, grouped by stage. A row opens the
 * existing issue view. Ready-to-merge rows show Merge, which always asks
 * first and then goes through the merge door; no key merges.
 *
 * PAN-6515 (D-1, D-10, NFR-3): a non-merged row of an opted-in project shows
 * its acceptance summary at the end of its body. The column reads acceptance
 * once per project per 25 rows, never once per row.
 */
import { useState } from 'react';
import { Check } from 'lucide-react';
import type { LoopPrRow, LoopPrStage } from '../../lib/loop/groups';
import { useSimpleActions } from '../../lib/simple/useSimpleActions';
import { useConfirm } from '../DialogProvider';
import { AcceptanceSummary, useLoopAcceptance } from '../factory-results';
import type { RowTone } from '../home/sheet/HomeRow';
import { RowButton } from '../home/sheet/RowButton';
import { LoopColumn, LoopEmpty, LoopGroupBar, LoopRow, LoopShowMore } from './LoopColumn';

export const MERGED_LIMIT = 5;
const MERGED_STEP = 25;

const STAGES: readonly { stage: LoopPrStage; label: string }[] = [
  { stage: 'ready', label: 'Ready to merge' },
  { stage: 'fixes', label: 'Needs fixes' },
  { stage: 'review', label: 'In review' },
  { stage: 'building', label: 'Being built' },
  { stage: 'outside', label: 'Outside the pipeline' },
  { stage: 'merged', label: 'Merged this week' },
];

const TONE: Record<LoopPrStage, RowTone> = {
  ready: 'needs-you',
  fixes: 'stuck',
  outside: 'stuck',
  review: 'live',
  building: 'live',
  merged: 'done',
};

const CHECKS: Record<NonNullable<LoopPrRow['checks']>, { word: string; className: string }> = {
  passed: { word: 'checks passed', className: 'text-state-done' },
  failed: { word: 'checks failed', className: 'text-state-stuck' },
  running: { word: 'checks running', className: 'text-muted-foreground' },
  unknown: { word: 'checks not known', className: 'text-muted-foreground' },
};

/** `#<n>` for a pull request, `!<n>` for a GitLab merge request. */
export function prLabel(row: Pick<LoopPrRow, 'number' | 'isMergeRequest'>): string {
  return `${row.isMergeRequest ? '!' : '#'}${row.number}`;
}

export interface LoopPrsColumnProps {
  groups: Record<LoopPrStage, LoopPrRow[]>;
  focused: boolean;
  selectedKey: string | null;
  onSelect(key: string): void;
  onOpen(issueId: string): void;
}

export function LoopPrsColumn({ groups, focused, selectedKey, onSelect, onOpen }: LoopPrsColumnProps) {
  const confirm = useConfirm();
  const { merge } = useSimpleActions();
  const [mergedLimit, setMergedLimit] = useState(MERGED_LIMIT);
  const total = STAGES.reduce((sum, { stage }) => sum + groups[stage].length, 0);
  const acceptance = useLoopAcceptance(
    STAGES.filter(({ stage }) => stage !== 'merged')
      .flatMap(({ stage }) => groups[stage])
      .map((row) => ({ issueId: row.derivation.issue.identifier, projectKey: row.projectKey ?? null })),
  );

  const askMerge = async (row: LoopPrRow) => {
    const issueId = row.derivation.issue.identifier;
    const ok = await confirm({
      title: `Merge ${prLabel(row)} into main?`,
      message: 'Checks passed and review approved. This uses the same merge door as the Merge button on the issue page.',
      confirmLabel: 'Merge',
      cancelLabel: 'Cancel',
    });
    if (ok) merge.mutate({ issueId });
  };

  const renderRow = (row: LoopPrRow) => {
    const id = row.derivation.issue.identifier;
    const merging = merge.isPending && merge.variables?.issueId === id;
    const checks = row.checks ? CHECKS[row.checks] : null;
    const acceptanceView = row.stage !== 'merged' && row.projectKey ? acceptance.get(id.toUpperCase()) : undefined;
    return (
      <LoopRow
        key={id}
        testId="loop-pr-row"
        rowKey={id}
        data={{ 'data-pr': String(row.number), 'data-issue': id, 'data-stage': row.stage }}
        selected={selectedKey === id}
        onSelect={onSelect}
        tone={TONE[row.stage]}
        lead={row.stage === 'merged' ? <Check aria-hidden className="h-3 w-3 text-state-done" /> : undefined}
        kind={(
          <>
            <span className="font-mono-ui text-[11px] text-body-foreground">{prLabel(row)}</span>
            <span className="font-mono-ui text-[11px] text-body-foreground">{id}</span>
            {row.projectKey ? <span>{row.projectKey}</span> : null}
          </>
        )}
        title={row.derivation.issue.title}
        onOpen={() => onOpen(id)}
        body={(
          <>
            <div className="mt-0.5 flex flex-wrap gap-2.5 text-[11.5px] text-muted-foreground">
              {row.stage === 'merged' ? (
                <span className="text-state-done">merged</span>
              ) : checks ? (
                <span className={checks.className}>{checks.word}</span>
              ) : null}
              {row.review ? <span>{row.review}</span> : null}
            </div>
            {acceptanceView?.status === 'ready' && row.projectKey ? (
              <div className="mt-1">
                <AcceptanceSummary view={acceptanceView} projectKey={row.projectKey} variant="row" />
              </div>
            ) : null}
          </>
        )}
        pinnedActions={row.stage === 'ready' ? (
          <RowButton variant="primary" testId="loop-merge" onClick={() => void askMerge(row)} disabled={merging}>
            {merging ? 'Merging…' : 'Merge'}
          </RowButton>
        ) : undefined}
      />
    );
  };

  return (
    <LoopColumn
      index={2}
      title="PRs"
      count={total}
      focused={focused}
      sub="Every run ends in a pull request. Open one for its diff, checks, terminal and conversation."
    >
      {total === 0 ? (
        <LoopEmpty title="No pull requests yet" detail="Start an issue and its pull request appears here." />
      ) : (
        STAGES.map(({ stage, label }) => {
          const rows = groups[stage];
          if (rows.length === 0) return null;
          const limit = stage === 'merged' ? mergedLimit : rows.length;
          return (
            <div key={stage} data-testid={`loop-pr-group-${stage}`}>
              <LoopGroupBar label={label} count={rows.length} />
              {rows.slice(0, limit).map(renderRow)}
              {stage === 'merged' ? (
                <LoopShowMore remaining={rows.length - limit} step={MERGED_STEP} onMore={() => setMergedLimit(limit + MERGED_STEP)} />
              ) : null}
            </div>
          );
        })
      )}
    </LoopColumn>
  );
}
